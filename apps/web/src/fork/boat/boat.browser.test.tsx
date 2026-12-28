import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BoatActionResult,
  BoatError,
  type BoatProjectPreflight,
  type BoatStatus,
  type BoatThreadView,
  FORK_BOAT_WS_METHODS,
  NOT_A_BOAT_THREAD,
} from "@t3tools/contracts/fork/boat";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { forkBoat } from "~/state/forkBoat";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { useBoatBoxQuestion } from "./boatBoxQuestion";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the socket is the only fake layer; the whole app runs over it
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const M = FORK_BOAT_WS_METHODS;
const TEMPLATES: BoatProjectPreflight = {
  refused: null,
  templates: [
    {
      id: "node",
      label: "Node",
      description: "Node 24 and pnpm",
      size: "4 vCPU, 8 GB",
      default: true,
    },
    { id: "browser", description: "Node plus Chrome", size: "8 vCPU, 16 GB", prepared: true },
  ],
};
const RUNNING: BoatStatus = {
  box: "bx_1",
  state: "idle",
  stopsAt: "2099-12-28T12:00:00.000Z",
  lastSync: { at: "2026-12-28T09:00:00.000Z", commit: "70e153eeeab6ae03" },
  refused: null,
  template: "browser",
  size: "8 vCPU, 16 GB",
  setup: "done",
};
const NO_BOX: BoatStatus = { box: null, state: null, refused: null };

const onBoat = (
  status: BoatStatus | null,
  extra: Partial<BoatThreadView> = {},
): BoatThreadView => ({
  ...NOT_A_BOAT_THREAD,
  binding: { enabled: true, templateId: "browser", ...(status?.box ? { boxId: status.box } : {}) },
  status,
  ...extra,
});

const availability = forkBoat.availability({ environmentId: ENVIRONMENT_ID, input: {} });

/** `lim-boat` behind the socket: what it shows for the thread, and the actions the app asked for. */
function installBoat(
  initial: BoatThreadView,
  preflight: BoatProjectPreflight = TEMPLATES,
  installed = true,
) {
  const actions: string[] = [];
  const state = {
    view: initial,
    finishError: null as string | null,
    installed,
    preflights: 0,
  };
  const act = (name: string, run: () => string) => () =>
    Effect.suspend(() => {
      actions.push(name);
      if (name === "finish" && state.finishError !== null) {
        return Effect.fail(
          new BoatError({ reason: "failed", message: state.finishError, exitCode: 125 }),
        );
      }
      const output = run();
      return Effect.succeed({ output, view: state.view } satisfies BoatActionResult);
    });
  const answers = [
    answerRpc(M.getAvailability, () => Effect.sync(() => ({ installed: state.installed }))),
    answerRpc(M.preflightProject, () =>
      Effect.sync(() => {
        state.preflights += 1;
        return preflight;
      }),
    ),
    answerRpc(M.getThreadStatus, () => Effect.sync(() => state.view)),
    answerRpc(
      M.startBox,
      act("start", () => {
        state.view = onBoat(RUNNING);
        return "";
      }),
    ),
    answerRpc(
      M.finishBox,
      act("finish", () => {
        state.view = onBoat({ ...RUNNING, state: "stopping" });
        return "stopped bx_1, with its disk kept";
      }),
    ),
    answerRpc(
      M.bringBack,
      act("back", () => "changed src/a.ts"),
    ),
  ];
  // The app's registry outlives each test, and keeps these answers for minutes.
  appAtomRegistry.refresh(availability);
  appAtomRegistry.refresh(
    forkBoat.preflight({ environmentId: ENVIRONMENT_ID, input: { projectId: PROJECT_ID } }),
  );
  return {
    actions,
    state,
    [Symbol.dispose]: () => {
      useBoatBoxQuestion.getState().question?.answer("cancelled");
      answers.forEach((answer) => answer[Symbol.dispose]());
    },
  };
}

const gitRepository = () =>
  answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 1,
    }),
  );

async function openDraft(name: string) {
  const draftId = DraftId.make(`draft-${name}`);
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make(`thread-${name}`),
      branch: "main",
    });
  const app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  return { app, draftId };
}
const draftOf = (draftId: DraftId) => useComposerDraftStore.getState().getDraftSession(draftId);

describe("a new thread", () => {
  it("offers Boat beside New worktree and launches with the template on screen", async () => {
    using _environment = installFakeEnvironment([]);
    using _boat = installBoat(NOT_A_BOAT_THREAD);
    using _git = gitRepository();
    using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
      Effect.succeed({ commands: [] }),
    );
    const launches: OrchestrationV2ThreadLaunchInput[] = [];
    using _launch = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      (input: OrchestrationV2ThreadLaunchInput) => {
        launches.push(input);
        return Effect.never;
      },
    );
    await page.viewport(1400, 900);
    const { app, draftId } = await openDraft("boat-launch");
    await using _app = app;

    expect(draftOf(draftId)?.boat).toBeUndefined();
    const workspace = page.getByRole("combobox", { name: "Workspace" });
    await userEvent.click(workspace);
    await userEvent.click(page.getByRole("option", { name: /^Boat/ }));
    await expect.element(workspace).toHaveTextContent("Boat");
    const strip = page.getByRole("button", { name: "Boat template: Node" }).first();
    await userEvent.click(strip);

    const browser = page.getByRole("menuitemradio", { name: /^browser/ });
    await expect.element(browser.getByText("Prepared")).toBeVisible();
    await expect.element(browser.getByText("Node plus Chrome")).toBeVisible();
    await expect.element(browser.getByText("Machine: 8 vCPU, 16 GB")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(page.getByTestId("composer-editor"));
    await cdp().send("Input.insertText", { text: "Fix the build" });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]?.workspaceStrategy).toMatchObject({
      type: "worktree",
      baseRef: "main",
      boat: { enabled: true, templateId: "node" },
    });
  });

  it("keeps a picked template with the draft, and drops Boat for any other workspace", async () => {
    using _environment = installFakeEnvironment([]);
    using _boat = installBoat(NOT_A_BOAT_THREAD);
    using _git = gitRepository();
    // Narrow enough for the one menu that holds every choice.
    await page.viewport(480, 900);
    const { app, draftId } = await openDraft("boat-compact");
    await using _app = app;
    await userEvent.click(page.getByRole("button", { name: "Current checkout" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /^Boat/ }));
    await userEvent.click(page.getByRole("button", { name: "Boat template: Node" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /^browser/ }));
    await vi.waitFor(() => expect(draftOf(draftId)?.boat).toEqual({ templateId: "browser" }));
    expect(draftOf(draftId)).toMatchObject({ envMode: "worktree", worktreePath: null });

    await userEvent.click(page.getByRole("button", { name: "Boat", exact: true }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "New worktree" }));
    await vi.waitFor(() => expect(draftOf(draftId)?.boat).toBeUndefined());
    expect(draftOf(draftId)?.envMode).toBe("worktree");
    await expect
      .element(page.getByRole("button", { name: /^Boat template/ }))
      .not.toBeInTheDocument();
  });

  it("says nothing of Boat on a machine without lim-boat", async () => {
    using _environment = installFakeEnvironment([]);
    using boat = installBoat(NOT_A_BOAT_THREAD, TEMPLATES, false);
    using _git = gitRepository();
    await page.viewport(1400, 900);
    const { app } = await openDraft("boat-missing");
    await using _app = app;
    await userEvent.click(page.getByRole("combobox", { name: "Workspace" }));
    await expect.element(page.getByRole("option", { name: "New worktree" })).toBeVisible();
    await vi.waitFor(() =>
      expect(AsyncResult.getOrThrow(appAtomRegistry.get(availability))).toEqual({
        installed: false,
      }),
    );
    await expect.element(page.getByRole("option", { name: /Boat/ })).not.toBeInTheDocument();
    expect(boat.state.preflights).toBe(0);
  });

  it("shows why a repo cannot go to Boat and leaves the choice disabled", async () => {
    const refused = "this repo is not approved to go to Boat; Lee decides on others";
    using _environment = installFakeEnvironment([]);
    using _boat = installBoat(NOT_A_BOAT_THREAD, { refused, templates: [] });
    using _git = gitRepository();
    await page.viewport(1400, 900);
    const { app } = await openDraft("boat-refused");
    await using _app = app;
    await userEvent.click(page.getByRole("combobox", { name: "Workspace" }));
    const option = page.getByRole("option", { name: /^Boat/ });
    await expect.element(option.getByText(refused)).toBeVisible();
    await expect.element(option).toHaveAttribute("aria-disabled", "true");
  });
});

const boatThread = (name: string) => ({
  ...threadWithHistory(name, 1),
  worktreePath: `/worktrees/${name}`,
});
const openThread = async (id: ThreadId) => {
  await page.viewport(1400, 900);
  return openApp(`/${ENVIRONMENT_ID}/${id}`);
};
const openRow = async (label: string) => {
  await userEvent.click(page.getByRole("button", { name: `Boat: ${label}` }));
};
const DELETED = onBoat(NO_BOX, { binding: { enabled: true, boxId: "bx_1" } });
const STOPPED = onBoat({ ...RUNNING, state: "stopped" });

describe("the thread's Boat row", () => {
  it("returns a running box's results, and offers no way to discard it", async () => {
    const thread = boatThread("thread-running");
    using _environment = installFakeEnvironment([thread]);
    using boat = installBoat(onBoat({ ...RUNNING, template: "node" }));
    await using _app = await openThread(thread.id);
    await openRow("Running");
    for (const text of ["Node", "Stops", "Last sync", "Machine: 8 vCPU, 16 GB"]) {
      await expect.element(page.getByText(text, { exact: true })).toBeVisible();
    }
    await expect.element(page.getByText(/local 70e153ee/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Return results" }));
    await expect.element(page.getByText("changed src/a.ts")).toBeVisible();
    expect(boat.actions).toEqual(["back"]);
    await expect.element(page.getByRole("button", { name: /discard/i })).not.toBeInTheDocument();
  });

  it("finishes to a stopped box that still wakes, and never says its results are back", async () => {
    const thread = boatThread("thread-stop");
    using _environment = installFakeEnvironment([thread]);
    using boat = installBoat(onBoat(RUNNING));
    await using _app = await openThread(thread.id);
    await openRow("Running");
    boat.state.finishError = "process 4242 still runs\nlim-boat: the box is kept";
    await userEvent.click(page.getByRole("button", { name: "Finish & stop" }));
    await expect
      .element(page.getByRole("alert").getByText(/process 4242 still runs/))
      .toBeVisible();
    await expect.element(page.getByText(/box and its worktree both stay/)).toBeVisible();

    boat.state.finishError = null;
    await userEvent.click(page.getByRole("button", { name: "Finish & stop" }));
    await expect.element(page.getByRole("button", { name: "Boat: Stopping…" })).toBeVisible();
    boat.state.view = STOPPED;
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    await expect.element(page.getByText(/may still hold results/)).toBeVisible();
    await expect.element(page.getByText("Stops", { exact: true })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Wake box" }));
    await expect.element(page.getByRole("button", { name: "Boat: Running" })).toBeVisible();
    expect(boat.actions).toEqual(["finish", "finish", "start"]);
  });

  it.each([
    ["Setup failed", onBoat({ ...RUNNING, setup: "failed" }), "Retry setup"],
    ["Setup running…", onBoat({ ...RUNNING, setup: "running" }), "Resume setup"],
    ["Did not start", onBoat(NO_BOX), "Retry start"],
  ] as const)("a box that reads %s offers its own start", async (label, view, action) => {
    const thread = boatThread(`thread-${action.replace(" ", "-")}`);
    using _environment = installFakeEnvironment([thread]);
    using boat = installBoat(view);
    await using _app = await openThread(thread.id);
    await openRow(label);
    await expect.element(page.getByRole("button", { name: "Wake box" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: action }));
    await expect.element(page.getByRole("button", { name: "Boat: Running" })).toBeVisible();
    expect(boat.actions).toEqual(["start"]);
  });

  it.each([
    ["No box", "deleted", DELETED],
    ["Setup running…", "setting-up", onBoat({ ...RUNNING, setup: "running" }, { starting: true })],
    ["Starting…", "starting", onBoat(NO_BOX, { starting: true })],
  ] as const)("a box that reads %s offers no start", async (label, name, view) => {
    const thread = boatThread(`thread-${name}`);
    using _environment = installFakeEnvironment([thread]);
    using _boat = installBoat(view);
    await using _app = await openThread(thread.id);
    await openRow(label);
    await expect.element(page.getByRole("button", { name: /^Refresh/ })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^(Wake|Retry|Resume)/ }))
      .not.toBeInTheDocument();
  });
});

const commands = (type: string) => dispatchedCommands().filter((command) => command.type === type);
const chooseThreadAction = async (title: string, action: string) => {
  await userEvent.click(page.getByRole("button", { name: `Thread actions for ${title}` }));
  await userEvent.click(page.getByRole("menuitem", { name: action, exact: true }));
};
const boatDialog = () => page.getByRole("dialog", { name: /has a Boat box/ });

describe("archiving a Boat thread", () => {
  it("does not archive while lim-boat refuses to finish the box, and says why", async () => {
    const thread = boatThread("thread-refused");
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using boat = installBoat(onBoat(RUNNING));
    boat.state.finishError = "lim-boat: both sides changed src/a.ts. Next: git diff";
    await using _app = await openThread(thread.id);
    await chooseThreadAction(thread.title, "Archive thread");
    const dialog = boatDialog();
    await userEvent.click(dialog.getByRole("button", { name: "Finish & stop box, then archive" }));
    await expect.element(dialog.getByRole("alert").getByText(/both sides changed/)).toBeVisible();
    expect(commands("thread.archive")).toEqual([]);

    boat.state.finishError = null;
    await userEvent.click(dialog.getByRole("button", { name: "Finish & stop box, then archive" }));
    await vi.waitFor(() => expect(commands("thread.archive")).toHaveLength(1));
    expect(boat.actions).toEqual(["finish", "finish"]);
  });

  it("keeps a stopped box that may hold results, and does nothing on Cancel", async () => {
    const thread = boatThread("thread-stopped");
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using boat = installBoat(STOPPED);
    await using _app = await openThread(thread.id);
    await chooseThreadAction(thread.title, "Archive thread");
    const dialog = boatDialog();
    await expect.element(dialog.getByText(/may still hold results/)).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: /^Finish/ })).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect.element(dialog).not.toBeInTheDocument();
    expect(commands("thread.archive")).toEqual([]);

    await chooseThreadAction(thread.title, "Archive thread");
    await userEvent.click(dialog.getByRole("button", { name: "Archive & keep stopped box" }));
    await vi.waitFor(() => expect(commands("thread.archive")).toHaveLength(1));
    expect(boat.actions).toEqual([]);
  });

  it("asks when lim-boat cannot say whether there is a box", async () => {
    const thread = boatThread("thread-unverified");
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using _boat = installBoat(onBoat(null, { statusError: "Boat did not answer" }));
    await using _app = await openThread(thread.id);
    await chooseThreadAction(thread.title, "Archive thread");
    await expect.element(boatDialog().getByText("Boat did not answer")).toBeVisible();
    expect(commands("thread.archive")).toEqual([]);
  });

  it.each([
    ["an ordinary worktree thread", "ordinary", NOT_A_BOAT_THREAD],
    ["a thread whose box was deleted", "discarded", DELETED],
    ["a thread that shares another's box", "sharing", onBoat(RUNNING, { shared: true })],
  ])("asks nothing for %s", async (_case, name, view) => {
    const thread = boatThread(`thread-${name}`);
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using _boat = installBoat(view);
    await using _app = await openThread(thread.id);
    await chooseThreadAction(thread.title, "Archive thread");
    await vi.waitFor(() => expect(commands("thread.archive")).toHaveLength(1));
  });
});

describe("deleting a Boat thread", () => {
  const deletePrompt = () => page.getByText("Delete the worktree too?");

  it("never offers to remove the worktree while its box exists", async () => {
    const thread = boatThread("thread-with-box");
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using boat = installBoat(onBoat(RUNNING));
    await using _app = await openThread(thread.id);
    await chooseThreadAction(thread.title, "Delete");
    await userEvent.click(page.getByRole("button", { name: "Confirm" }));
    await userEvent.click(
      boatDialog().getByRole("button", { name: "Finish & stop box, then delete thread" }),
    );
    // Past the question, the thread leaves the list with no word about its worktree.
    await expect.element(page.getByText("No threads yet")).toBeVisible();
    await expect.element(deletePrompt()).not.toBeInTheDocument();
    expect(boat.actions).toEqual(["finish"]);
  });

  it("offers it again once the box is deleted", async () => {
    const thread = boatThread("thread-without-box");
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using _boat = installBoat(DELETED);
    await using _app = await openThread(thread.id);
    await chooseThreadAction(thread.title, "Delete");
    await userEvent.click(page.getByRole("button", { name: "Confirm" }));
    await expect.element(deletePrompt()).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  });
});
