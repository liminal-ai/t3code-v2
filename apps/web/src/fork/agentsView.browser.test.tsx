// oxlint-disable t3code/no-mock-soup-in-tests -- fork suite written before upstream banned mocks in new tests (#53201), like the suites upstream allowlists.
import "~/index.css";

import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { agentRosterKey } from "@t3tools/client-runtime/fork/agent-roster";
import { AGENT_THREAD_TAG } from "@t3tools/client-runtime/fork/thread-agents";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import Sidebar from "../components/Sidebar";
import { SidebarThreadHeader } from "../components/sidebar/SidebarThreadHeader";
import { SidebarProvider } from "../components/ui/sidebar";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { readLocalApi } from "../localApi";
import { openCommandPalette } from "../commandPaletteBus";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import {
  readEnvironmentServerConfigLoaded,
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
  useServerConfigs,
  useThreadShell,
} from "../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import { createSearchHighlight } from "../components/sidebar/SidebarSearchResults";
import {
  AGENT_ORDER_STORAGE_KEY,
  HIDDEN_AGENTS_EXPANDED_STORAGE_KEY,
  HIDDEN_AGENTS_STORAGE_KEY,
  SIDEBAR_MODE_STORAGE_KEY,
} from "./sidebarMode";
import { SidebarModeSwitch } from "./SidebarModeSwitch";
import { resolveSidebarModeMinimumWidth } from "./sidebarModeWidth";
import { ThreadAgentRow } from "./ThreadAgentRow";

vi.mock("../state/entities", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../commandPaletteBus", { spy: true });
vi.mock("../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const project = (id: ProjectId): Project => ({
  id,
  environmentId,
  title: id,
  workspaceRoot: `/projects/${id}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
});

const running = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-01-05T00:00:00.000Z",
};

function shell(
  id: string,
  agent: boolean,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const base = makeThreadFixture({
    environmentId,
    projectId: projectA,
    id: ThreadId.make(id),
    title: id,
  });
  return {
    ...base,
    ...(agent
      ? {
          pinnedAt: "2026-01-02T00:00:00.000Z",
          source: { ...base.source, tags: [AGENT_THREAD_TAG] },
        }
      : {}),
    ...overrides,
  };
}

const keyOf = (id: string) => agentRosterKey({ environmentId, id: ThreadId.make(id) });

type CommandName = "pin" | "unpin" | "setTag";
type SentCommand = {
  readonly command: CommandName;
  readonly threadId: ThreadId;
  readonly tagged?: boolean;
};

function fakeServer(initial: EnvironmentThreadShell[]) {
  let threads = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const snapshot = () => threads;
  const useThreads = () => useSyncExternalStore(subscribe, snapshot);
  const sent: SentCommand[] = [];
  const update = (
    threadId: string,
    change: (thread: EnvironmentThreadShell) => EnvironmentThreadShell,
  ) => {
    threads = threads.map((thread) => (thread.id === threadId ? change(thread) : thread));
    for (const listener of listeners) listener();
  };
  const handlers: Record<CommandName, (input: { threadId: ThreadId; tagged?: boolean }) => void> = {
    pin: ({ threadId }) =>
      update(threadId, (thread) => ({ ...thread, pinnedAt: "2026-01-03T00:00:00.000Z" })),
    unpin: ({ threadId }) => update(threadId, (thread) => ({ ...thread, pinnedAt: null })),
    setTag: ({ threadId, tagged }) =>
      update(threadId, (thread) => ({
        ...thread,
        source: { ...thread.source, tags: tagged ? [AGENT_THREAD_TAG] : [] },
      })),
  };
  const spies = new Map<unknown, CommandName>([
    [threadEnvironment.pin, "pin"],
    [threadEnvironment.unpin, "unpin"],
    [threadEnvironment.setTag, "setTag"],
  ]);
  vi.mocked(useQuietThreadShells).mockImplementation(useThreads);
  vi.mocked(useThreadShell).mockImplementation(
    (ref) => useThreads().find((thread) => thread.id === ref?.threadId) ?? null,
  );
  vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
  vi.mocked(useOrchestrationCommand).mockImplementation(((command: unknown) => {
    const name = spies.get(command);
    return async (call: { input: { threadId: ThreadId; tagged?: boolean } }) => {
      if (name !== undefined) {
        sent.push({
          command: name,
          threadId: call.input.threadId,
          ...(call.input.tagged === undefined ? {} : { tagged: call.input.tagged }),
        });
        handlers[name](call.input);
      }
      return { _tag: "Success", value: { sequence: 1 } };
    };
  }) as never);
  return { sent, update };
}

const showMenu = vi.fn();

function mockApp(
  threads: EnvironmentThreadShell[],
  options: { readonly routeThreadId?: string } = {},
) {
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([project(projectA), project(projectB)]);
  const routeThreadRef =
    options.routeThreadId === undefined
      ? null
      : { environmentId, threadId: ThreadId.make(options.routeThreadId) };
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef === null ? null : { kind: "server", threadRef: routeThreadRef },
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId, projectId: projectA },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        environmentId,
        {
          scratchWorkspaceRoot: null,
          shellThreadFamilies: false,
          environment: { capabilities: {} },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId]));
  showMenu.mockReset().mockResolvedValue(null);
  vi.mocked(readLocalApi).mockReturnValue({
    contextMenu: { show: showMenu, close: vi.fn() },
  } as never);
  return fakeServer(threads);
}

const sidebar = (
  <SidebarProvider>
    <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
  </SidebarProvider>
);

/** The sidebar's stored view, agent order and hidden agents, cleared when the test ends. */
function sidebarStorage() {
  return {
    set: (key: string, value: string) => localStorage.setItem(key, value),
    [Symbol.dispose]: () => {
      localStorage.removeItem(SIDEBAR_MODE_STORAGE_KEY);
      localStorage.removeItem(AGENT_ORDER_STORAGE_KEY);
      localStorage.removeItem(HIDDEN_AGENTS_STORAGE_KEY);
      localStorage.removeItem(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY);
    },
  };
}

function rowOf(container: HTMLElement, title: string) {
  return [...container.querySelectorAll<HTMLElement>("[data-sidebar-row]")].find(
    (row) => row.getAttribute("aria-label")?.split(",")[0] === title,
  );
}

function rowTitles(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("[data-sidebar-row]")].map(
    (row) => row.getAttribute("aria-label")?.split(",")[0] ?? "",
  );
}

function segment(container: HTMLElement, mode: "inbox" | "agents") {
  return container.querySelector<HTMLButtonElement>(`[data-sidebar-mode="${mode}"]`)!;
}

async function switchTo(container: HTMLElement, mode: "inbox" | "agents") {
  await userEvent.click(segment(container, mode));
  await vi.waitFor(() =>
    expect(segment(container, mode).getAttribute("aria-pressed")).toBe("true"),
  );
}

async function openMenu(container: HTMLElement, title: string) {
  const row = rowOf(container, title)!;
  await act(() => {
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
    );
  });
  await vi.waitFor(() => expect(showMenu).toHaveBeenCalled());
}

/** Presses a row, carries it past the middle of another in two moves, and lets go there. */
async function dragRow(container: HTMLElement, title: string, overTitle: string) {
  const row = rowOf(container, title)!;
  const start = row.getBoundingClientRect();
  const target = rowOf(container, overTitle)!.getBoundingClientRect();
  const down = target.top > start.top;
  const near = down ? target.top + 4 : target.bottom - 4;
  const far = down ? target.bottom - 4 : target.top + 4;
  const pointer = (type: string, y: number, buttons: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: 1,
      button: 0,
      buttons,
      clientX: start.left + 20,
      clientY: y,
    });
  await act(() => row.dispatchEvent(pointer("pointerdown", start.top + 18, 1)));
  for (const y of [start.top + (down ? 30 : 6), near, far]) {
    await act(() => document.dispatchEvent(pointer("pointermove", y, 1)));
  }
  await act(() => document.dispatchEvent(pointer("pointerup", far, 0)));
}

describe("Inbox", () => {
  it("starts in Inbox, and promoted agents leave every Inbox section", async () => {
    using _storage = sidebarStorage();
    mockApp([
      shell("plain-thread", false),
      shell("pinned-thread", false, { pinnedAt: "2026-01-02T00:00:00.000Z" }),
      shell("lead-agent", true),
      shell("settled-agent", true, {
        settledOverride: "settled",
        settledAt: "2026-01-02T00:00:00.000Z",
      }),
    ]);
    await using screen = await render(sidebar);
    expect(segment(screen.container, "inbox").getAttribute("aria-pressed")).toBe("true");
    expect(rowOf(screen.container, "plain-thread")).toBeDefined();
    expect(rowOf(screen.container, "pinned-thread")).toBeDefined();
    expect(rowOf(screen.container, "lead-agent")).toBeUndefined();
    expect(rowOf(screen.container, "settled-agent")).toBeUndefined();
    expect(screen.container.querySelector('[data-sidebar-row="shelf:agents"]')).toBeNull();
  });

  it("says Inbox is empty, not that there are no threads, when every thread is an agent", async () => {
    using _storage = sidebarStorage();
    mockApp([shell("lead-agent", true)]);
    await using screen = await render(sidebar);
    await expect.element(screen.getByText("Nothing in Inbox")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("No threads yet");
  });

  it("Promote to agent pins, then tags, and moves the open thread to the end of Agents", async () => {
    using _storage = sidebarStorage();
    const { sent } = mockApp([shell("earlier-agent", true), shell("plain-thread", false)], {
      routeThreadId: "plain-thread",
    });
    await using screen = await render(sidebar);
    showMenu.mockResolvedValueOnce("agent-pin");
    await openMenu(screen.container, "plain-thread");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toEqual([
      { command: "pin", threadId: ThreadId.make("plain-thread") },
      { command: "setTag", threadId: ThreadId.make("plain-thread"), tagged: true },
    ]);
    await vi.waitFor(() => expect(rowOf(screen.container, "plain-thread")).toBeUndefined());
    await switchTo(screen.container, "agents");
    expect(rowTitles(screen.container)).toEqual(["earlier-agent", "plain-thread"]);
    expect(rowOf(screen.container, "plain-thread")!.getAttribute("aria-current")).toBe("page");
  });
});

describe("Agents view", () => {
  it("remembers the chosen view across a reload", async () => {
    using _storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true)]);
    {
      await using screen = await render(sidebar);
      await switchTo(screen.container, "agents");
      expect(localStorage.getItem(SIDEBAR_MODE_STORAGE_KEY)).toBe('"agents"');
    }
    await using screen = await render(sidebar);
    expect(segment(screen.container, "agents").getAttribute("aria-pressed")).toBe("true");
    expect(rowTitles(screen.container)).toEqual(["lead-agent"]);
  });

  it("reads an unknown stored view as Inbox", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"channels"');
    mockApp([shell("plain-thread", false)]);
    await using screen = await render(sidebar);
    expect(segment(screen.container, "inbox").getAttribute("aria-pressed")).toBe("true");
  });

  it("lists every agent across projects in one flat roster that activity never reorders", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    const { update } = mockApp([
      shell("plain-thread", false),
      shell("old-agent", true, { pinnedAt: "2026-01-01T00:00:00.000Z" }),
      shell("other-project-agent", true, {
        projectId: projectB,
        pinnedAt: "2026-01-02T00:00:00.000Z",
      }),
      shell("new-agent", true, { pinnedAt: "2026-01-03T00:00:00.000Z" }),
    ]);
    await using screen = await render(sidebar);
    expect(rowTitles(screen.container)).toEqual(["old-agent", "other-project-agent", "new-agent"]);
    expect(screen.container.querySelector("[data-project-folder]")).toBeNull();
    expect(screen.container.textContent).not.toContain("Working");

    await act(() =>
      update("new-agent", (thread) => ({
        ...thread,
        runtime: running,
        latestUserMessageAt: "2026-02-01T00:00:00.000Z",
        updatedAt: "2026-02-01T00:00:00.000Z",
      })),
    );
    await vi.waitFor(() =>
      expect(
        rowOf(screen.container, "new-agent")!
          .querySelector("[data-agent-activity]")
          ?.getAttribute("data-agent-activity"),
      ).toBe("working"),
    );
    expect(rowTitles(screen.container)).toEqual(["old-agent", "other-project-agent", "new-agent"]);
  });

  it("shows a spinner for a running agent and a status glyph for one that needs you", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    mockApp([
      shell("running-agent", true, { runtime: running }),
      shell("asking-agent", true, { hasPendingApprovals: true }),
      shell("quiet-agent", true),
    ]);
    await using screen = await render(sidebar);
    const activity = (title: string) =>
      rowOf(screen.container, title)!
        .querySelector("[data-agent-activity]")
        ?.getAttribute("data-agent-activity");
    expect(activity("running-agent")).toBe("working");
    expect(activity("asking-agent")).toBe("attention");
    expect(activity("quiet-agent")).toBe("idle");
    expect(rowOf(screen.container, "running-agent")!.getAttribute("aria-label")).toContain(
      "Working",
    );
    expect(rowOf(screen.container, "asking-agent")!.getAttribute("aria-label")).toContain(
      "Approval",
    );
    const slot = (title: string) =>
      rowOf(screen.container, title)!
        .querySelector("[data-agent-activity]")!
        .getBoundingClientRect();
    for (const title of ["running-agent", "asking-agent", "quiet-agent"]) {
      expect(slot(title).width).toBe(16);
    }
  });

  it("follows the saved order, and places an agent it does not name last", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(AGENT_ORDER_STORAGE_KEY, JSON.stringify([keyOf("second"), keyOf("first")]));
    mockApp([
      shell("first", true, { pinnedAt: "2026-01-01T00:00:00.000Z" }),
      shell("second", true, { pinnedAt: "2026-01-02T00:00:00.000Z" }),
      shell("unsaved", true, { pinnedAt: "2025-12-01T00:00:00.000Z" }),
    ]);
    await using screen = await render(sidebar);
    expect(rowTitles(screen.container)).toEqual(["second", "first", "unsaved"]);
  });

  it("moves the focused agent with Alt+Down, keeps focus on it, and says where it went", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    mockApp([
      shell("alpha", true, { pinnedAt: "2026-01-01T00:00:00.000Z" }),
      shell("beta", true, { pinnedAt: "2026-01-02T00:00:00.000Z" }),
      shell("gamma", true, { pinnedAt: "2026-01-03T00:00:00.000Z" }),
    ]);
    await using screen = await render(sidebar);
    rowOf(screen.container, "alpha")!.focus();
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    await vi.waitFor(() => expect(rowTitles(screen.container)).toEqual(["beta", "alpha", "gamma"]));
    expect(JSON.parse(localStorage.getItem(AGENT_ORDER_STORAGE_KEY)!)).toEqual([
      keyOf("beta"),
      keyOf("alpha"),
      keyOf("gamma"),
    ]);
    await vi.waitFor(() => expect(document.activeElement).toBe(rowOf(screen.container, "alpha")));
    expect(screen.container.querySelector('[role="status"].sr-only')?.textContent).toBe(
      "alpha moved to 2 of 3",
    );
  });

  it("reorders by dragging a row, and a plain click still opens it", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    mockApp([
      shell("alpha", true, { pinnedAt: "2026-01-01T00:00:00.000Z" }),
      shell("beta", true, { pinnedAt: "2026-01-02T00:00:00.000Z" }),
      shell("gamma", true, { pinnedAt: "2026-01-03T00:00:00.000Z" }),
    ]);
    await using screen = await render(sidebar, { router: "/" });
    await dragRow(screen.container, "alpha", "gamma");
    await vi.waitFor(() => expect(rowTitles(screen.container)).toEqual(["beta", "gamma", "alpha"]));

    await userEvent.click(rowOf(screen.container, "beta")!);
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/${environmentId}/beta`),
    );
  });

  it("explains how to promote a thread when there are no agents", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    mockApp([shell("plain-thread", false)]);
    await using screen = await render(sidebar);
    await expect.element(screen.getByText("No agents yet")).toBeInTheDocument();
    await expect.element(screen.getByText("Promote to agent")).toBeInTheDocument();
    expect(rowOf(screen.container, "plain-thread")).toBeUndefined();
  });

  it("offers Hide, Move to Inbox, rename and delete on an agent row, and no pin, settle or snooze", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    mockApp([shell("lead-agent", true)]);
    await using screen = await render(sidebar);
    await openMenu(screen.container, "lead-agent");
    const ids = (showMenu.mock.calls.at(-1)![0] as ReadonlyArray<{ id: string }>).map(
      (item) => item.id,
    );
    expect(ids).toContain("agent-hide");
    expect(ids).toContain("agent-unpin");
    expect(ids).toContain("rename");
    expect(ids).toContain("delete");
    for (const id of ["pin", "unpin", "agent-pin", "settle", "unsettle", "snooze", "unsnooze"]) {
      expect(ids).not.toContain(id);
    }
  });
});

const hiddenToggle = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('[data-sidebar-row="shelf:hidden-agents"]');

/** The rows above the Hidden header, those under it, and the header itself. */
function agentSections(container: HTMLElement) {
  const titles = (section: string) =>
    [...container.querySelectorAll(`[data-sidebar-section="${section}"] [data-sidebar-row]`)].map(
      (row) => row.getAttribute("aria-label")?.split(",")[0] ?? "",
    );
  return {
    listed: titles("agents"),
    hidden: titles("hidden-agents"),
    header: hiddenToggle(container)?.textContent ?? null,
  };
}

async function chooseFromMenu(container: HTMLElement, title: string, action: string) {
  showMenu.mockReset().mockResolvedValueOnce(action);
  await openMenu(container, title);
}

const pinnedInOrder = (titles: readonly string[]) =>
  titles.map((title, index) =>
    shell(title, true, { pinnedAt: `2026-01-0${index + 1}T00:00:00.000Z` }),
  );

const finishedRun = {
  runId: RunId.make("run-1"),
  status: "completed" as const,
  requestedAt: "2026-01-05T10:00:00.000Z",
  startedAt: "2026-01-05T10:00:00.000Z",
  completedAt: "2026-01-05T11:00:00.000Z",
  assistantMessageId: null,
};

describe("Hidden agents", () => {
  it("moves a hidden agent under a closed Hidden header, and brings it back to its place", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    const { sent } = mockApp(pinnedInOrder(["alpha", "observer", "gamma"]));
    {
      await using screen = await render(sidebar);
      expect(hiddenToggle(screen.container)).toBeNull();
      await chooseFromMenu(screen.container, "observer", "agent-hide");
      await vi.waitFor(() =>
        expect(agentSections(screen.container)).toEqual({
          listed: ["alpha", "gamma"],
          hidden: [],
          header: "Hidden1",
        }),
      );
      expect(hiddenToggle(screen.container)!.getAttribute("aria-expanded")).toBe("false");
      expect(JSON.parse(localStorage.getItem(HIDDEN_AGENTS_STORAGE_KEY)!)).toEqual([
        keyOf("observer"),
      ]);
    }
    // A reload keeps both the choice and the open header.
    {
      await using screen = await render(sidebar);
      expect(agentSections(screen.container).listed).toEqual(["alpha", "gamma"]);
      await userEvent.click(hiddenToggle(screen.container)!);
      await vi.waitFor(() => expect(agentSections(screen.container).hidden).toEqual(["observer"]));
    }
    await using screen = await render(sidebar);
    expect(agentSections(screen.container).hidden).toEqual(["observer"]);
    await chooseFromMenu(screen.container, "observer", "agent-unhide");
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toEqual({
        listed: ["alpha", "observer", "gamma"],
        hidden: [],
        header: null,
      }),
    );
    // Hiding is this client's own choice: the thread itself never changes.
    expect(sent).toEqual([]);
  });

  it("shows a hidden agent in its place while it asks, says so, and puts it back after", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("observer")]));
    storage.set(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY, "true");
    const { update } = mockApp([
      ...pinnedInOrder(["alpha", "observer", "gamma"]),
      shell("plain-thread", false),
    ]);
    await using screen = await render(sidebar);
    expect(agentSections(screen.container).hidden).toEqual(["observer"]);
    expect(rowOf(screen.container, "observer")!.getAttribute("aria-label")).not.toContain(
      "hidden agent",
    );

    await act(() => update("observer", (thread) => ({ ...thread, hasPendingUserInput: true })));
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toEqual({
        listed: ["alpha", "observer", "gamma"],
        hidden: [],
        header: null,
      }),
    );
    expect(rowOf(screen.container, "observer")!.getAttribute("aria-label")).toBe(
      "observer, Input, hidden agent, project-a",
    );
    expect(
      rowOf(screen.container, "observer")!.querySelector('[data-testid="surfaced-agent-mark"]')!
        .textContent,
    ).toBe("Input");
    // The button of the other view counts it once.
    await switchTo(screen.container, "inbox");
    expect(segment(screen.container, "agents").getAttribute("aria-label")).toBe(
      "Agents (1 need you)",
    );
    await switchTo(screen.container, "agents");

    // Reading it answers nothing, so it stays.
    await act(() =>
      update("observer", (thread) => ({ ...thread, lastVisitedAt: "2026-02-01T00:00:00.000Z" })),
    );
    expect(agentSections(screen.container).listed).toEqual(["alpha", "observer", "gamma"]);

    await act(() => update("observer", (thread) => ({ ...thread, hasPendingUserInput: false })));
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toEqual({
        listed: ["alpha", "gamma"],
        hidden: ["observer"],
        header: "Hidden1",
      }),
    );
    expect(JSON.parse(localStorage.getItem(HIDDEN_AGENTS_STORAGE_KEY)!)).toEqual([
      keyOf("observer"),
    ]);
  });

  it("names a failure and a usage limit as what they are, not as a question", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("broken"), keyOf("limited")]));
    const failed = { ...running, status: "failed" as const, lastError: "Stopped" };
    mockApp([
      shell("broken", true, { runtime: failed }),
      shell("limited", true, { runtime: { ...failed, lastErrorClass: "usage_limit" } }),
    ]);
    await using screen = await render(sidebar);
    expect(rowOf(screen.container, "broken")!.getAttribute("aria-label")).toBe(
      "broken, Failed, hidden agent, project-a",
    );
    expect(rowOf(screen.container, "limited")!.getAttribute("aria-label")).toBe(
      "limited, Limited, hidden agent, project-a",
    );
  });

  it("offers Unhide on a surfaced agent, which then stays when its question is answered", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("observer")]));
    const { update } = mockApp([shell("observer", true, { hasPendingUserInput: true })]);
    await using screen = await render(sidebar);
    await chooseFromMenu(screen.container, "observer", "agent-unhide");
    const ids = (showMenu.mock.calls.at(-1)![0] as ReadonlyArray<{ id: string }>).map(
      (item) => item.id,
    );
    expect(ids).toContain("agent-unhide");
    expect(ids).not.toContain("agent-hide");
    await act(() => update("observer", (thread) => ({ ...thread, hasPendingUserInput: false })));
    expect(agentSections(screen.container)).toEqual({
      listed: ["observer"],
      hidden: [],
      header: null,
    });
  });

  it("keeps routine work and unread turns under Hidden, with an unread count while closed", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(
      HIDDEN_AGENTS_STORAGE_KEY,
      JSON.stringify([keyOf("busy"), keyOf("done"), keyOf("quiet")]),
    );
    mockApp([
      shell("lead", true),
      shell("busy", true, { runtime: running }),
      shell("done", true, { latestRun: finishedRun, lastVisitedAt: "2026-01-05T10:30:00.000Z" }),
      shell("quiet", true),
    ]);
    await using screen = await render(sidebar);
    expect(agentSections(screen.container)).toEqual({
      listed: ["lead"],
      hidden: [],
      header: "Hidden1 unread3",
    });
    await userEvent.click(hiddenToggle(screen.container)!);
    // Open, each row shows its own dot instead.
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toEqual({
        listed: ["lead"],
        hidden: ["busy", "done", "quiet"],
        header: "Hidden3",
      }),
    );
    // From Inbox, hidden agents that need nothing light no dot on the Agents button.
    await switchTo(screen.container, "inbox");
    expect(segment(screen.container, "agents").querySelector("[data-mode-cue]")).toBeNull();
  });

  it("says where the agents are when all are hidden, and opens from the keyboard", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("alpha"), keyOf("beta")]));
    const { update } = mockApp(pinnedInOrder(["alpha", "beta"]));
    await using screen = await render(sidebar);
    await expect.element(screen.getByText("All agents are hidden")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("No agents yet");

    hiddenToggle(screen.container)!.focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() =>
      expect(agentSections(screen.container).hidden).toEqual(["alpha", "beta"]),
    );
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rowOf(screen.container, "alpha"));
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(hiddenToggle(screen.container));

    await act(() => update("beta", (thread) => ({ ...thread, hasPendingApprovals: true })));
    await vi.waitFor(() => expect(agentSections(screen.container).listed).toEqual(["beta"]));
    expect(screen.container.textContent).not.toContain("All agents are hidden");
  });

  it("keeps the open agent's row under a closed Hidden", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("alpha"), keyOf("beta")]));
    mockApp(pinnedInOrder(["alpha", "beta", "gamma"]), { routeThreadId: "beta" });
    await using screen = await render(sidebar);
    expect(agentSections(screen.container)).toEqual({
      listed: ["gamma"],
      hidden: ["beta"],
      header: "Hidden2",
    });
    expect(rowOf(screen.container, "beta")!.getAttribute("aria-current")).toBe("page");
  });

  it("moves an agent past hidden ones with Alt+Down, within its own section", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("h1"), keyOf("h2")]));
    storage.set(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY, "true");
    const { update } = mockApp(pinnedInOrder(["alpha", "h1", "beta", "h2"]));
    await using screen = await render(sidebar);
    rowOf(screen.container, "alpha")!.focus();
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toMatchObject({
        listed: ["beta", "alpha"],
        hidden: ["h1", "h2"],
      }),
    );
    expect(screen.container.querySelector('p[role="status"].sr-only')?.textContent).toBe(
      "alpha moved to 2 of 2",
    );
    // At the end of its section the row stays, and never enters Hidden.
    await vi.waitFor(() => expect(document.activeElement).toBe(rowOf(screen.container, "alpha")));
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(agentSections(screen.container).listed).toEqual(["beta", "alpha"]);
    expect(JSON.parse(localStorage.getItem(AGENT_ORDER_STORAGE_KEY)!)).toEqual(
      ["h1", "beta", "alpha", "h2"].map(keyOf),
    );

    // A hidden agent that asks comes up in the place the order still holds for it.
    await act(() => update("h1", (thread) => ({ ...thread, hasPendingApprovals: true })));
    await vi.waitFor(() =>
      expect(agentSections(screen.container).listed).toEqual(["h1", "beta", "alpha"]),
    );
  });

  it("keeps a dragged agent in its section when it is dropped on a hidden one", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("h1"), keyOf("h2")]));
    storage.set(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY, "true");
    mockApp(pinnedInOrder(["alpha", "beta", "gamma", "h1", "h2"]));
    await using screen = await render(sidebar, { router: "/" });
    await dragRow(screen.container, "alpha", "h2");
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toMatchObject({
        listed: ["beta", "gamma", "alpha"],
        hidden: ["h1", "h2"],
      }),
    );
    await dragRow(screen.container, "h2", "h1");
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toMatchObject({
        listed: ["beta", "gamma", "alpha"],
        hidden: ["h2", "h1"],
      }),
    );
  });

  it("Move to Inbox takes a hidden agent out of Agents, where Unhide would keep it", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("observer")]));
    storage.set(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY, "true");
    const { sent } = mockApp(pinnedInOrder(["alpha", "observer"]));
    await using screen = await render(sidebar);
    await chooseFromMenu(screen.container, "observer", "agent-unpin");
    const labels = (showMenu.mock.calls.at(-1)![0] as ReadonlyArray<{ label: string }>)
      .slice(0, 2)
      .map((item) => item.label);
    expect(labels).toEqual(["Unhide agent", "Move to Inbox"]);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await vi.waitFor(() =>
      expect(agentSections(screen.container)).toEqual({
        listed: ["alpha"],
        hidden: [],
        header: null,
      }),
    );
    await switchTo(screen.container, "inbox");
    expect(rowOf(screen.container, "observer")).toBeDefined();
    expect(rowOf(screen.container, "alpha")).toBeUndefined();
  });

  it("shows a thread again when it is promoted after it was hidden", async () => {
    using storage = sidebarStorage();
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("plain-thread")]));
    const { sent } = mockApp([shell("plain-thread", false)]);
    await using screen = await render(sidebar);
    await chooseFromMenu(screen.container, "plain-thread", "agent-pin");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await switchTo(screen.container, "agents");
    expect(agentSections(screen.container).listed).toEqual(["plain-thread"]);
  });
});

describe("switching views", () => {
  it("clears search, keeps the open thread, and highlights it only in the view that lists it", async () => {
    using _storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true)], {
      routeThreadId: "lead-agent",
    });
    await using screen = await render(sidebar);
    expect(rowOf(screen.container, "lead-agent")).toBeUndefined();
    expect(segment(screen.container, "inbox").getAttribute("aria-pressed")).toBe("true");

    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "plain");
    await switchTo(screen.container, "agents");
    await expect.element(search).toHaveValue("");
    expect(rowOf(screen.container, "lead-agent")!.getAttribute("aria-current")).toBe("page");

    await switchTo(screen.container, "inbox");
    expect(rowOf(screen.container, "plain-thread")!.getAttribute("aria-current")).toBeNull();
  });

  it("hides the project scope in Agents, which lists every project", async () => {
    using _storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true)]);
    await using screen = await render(sidebar);
    const headerActions = () =>
      [
        ...screen.container
          .querySelector("[data-sidebar-mode-switch]")!
          .parentElement!.lastElementChild!.querySelectorAll("button"),
      ].map((button) => button.getAttribute("aria-label"));
    expect(headerActions()).toEqual(["Projects", "New thread"]);
    await switchTo(screen.container, "agents");
    expect(headerActions()).toEqual(["New thread"]);
  });

  it("logs no React error across repeated switches", async () => {
    using _storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true)]);
    using consoleError = vi.spyOn(console, "error");
    await using screen = await render(sidebar);
    for (let round = 0; round < 3; round += 1) {
      await switchTo(screen.container, "agents");
      await switchTo(screen.container, "inbox");
    }
    expect(consoleError.mock.calls.map((call) => String(call[0]))).toEqual([]);
  });

  it("adds no height to the header in either view", async () => {
    using _storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true)]);
    await using plain = await render(
      <SidebarProvider>
        <div className="w-64">
          <SidebarThreadHeader
            hasProjects
            projectScope={<button type="button">Scope</button>}
            onNewThread={() => {}}
            newThreadDisabled={false}
            newThreadShortcutLabel={null}
            newThreadInProjectShortcutLabel={null}
            showNewThreadInProjectHint={false}
            searchInputRef={{ current: null }}
            searchQuery=""
            onSearchQueryChange={() => {}}
            onSearchFocus={() => {}}
            onSearchKeyDown={() => {}}
            isSearching={false}
            searchResultKeys={[]}
            searchHighlight={createSearchHighlight()}
            onClearSearch={() => {}}
          />
        </div>
      </SidebarProvider>,
    );
    const baselineRow = plain.container
      .querySelector('[aria-label="Search threads"]')!
      .closest(".isolate")!;
    const baseline = baselineRow.getBoundingClientRect().height;
    await using screen = await render(sidebar);
    const headerRow = () =>
      screen.container.querySelector("[data-sidebar-mode-switch]")!.parentElement!;
    expect(baseline).toBe(32);
    expect(headerRow().getBoundingClientRect().height).toBe(baseline);
    await switchTo(screen.container, "agents");
    expect(headerRow().getBoundingClientRect().height).toBe(baseline);
  });
});

describe("New thread", () => {
  it("ignores the Inbox project scope in Agents and keeps it for Inbox", async () => {
    using storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true, { projectId: projectB })]);
    const handleNewThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: projectB },
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    const openPalette = vi.mocked(openCommandPalette).mockImplementation(() => {});
    using stack = new DisposableStack();
    stack.defer(() => openPalette.mockReset());
    const previous = useUiStateStore.getState().sidebarProjectScopeKeys;
    stack.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: previous }));
    const keyOfProjectA = buildSidebarProjectSnapshots({
      projects: [project(projectA)],
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: () => null,
    })[0]!.projectKey;
    useUiStateStore.setState({ sidebarProjectScopeKeys: [keyOfProjectA] });
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    await using screen = await render(sidebar);
    const newThread = screen.getByRole("button", { name: "New thread", exact: true });

    await userEvent.click(newThread);
    expect(handleNewThread).not.toHaveBeenCalled();
    expect(openPalette).toHaveBeenCalledWith({ open: "new-thread-in" });

    await userEvent.click(newThread, { modifiers: ["Shift"] });
    await vi.waitFor(() =>
      expect(handleNewThread).toHaveBeenCalledWith({ environmentId, projectId: projectB }),
    );

    handleNewThread.mockClear();
    await switchTo(screen.container, "inbox");
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([keyOfProjectA]);
    await userEvent.click(newThread);
    await vi.waitFor(() =>
      expect(handleNewThread).toHaveBeenCalledWith({ environmentId, projectId: projectA }),
    );
  });
});

describe("narrowest widths", () => {
  it("keeps the whole Search placeholder and the clear button at each view's minimum width", async () => {
    using storage = sidebarStorage();
    mockApp([shell("plain-thread", false), shell("lead-agent", true)]);
    for (const mode of ["inbox", "agents"] as const) {
      storage.set(SIDEBAR_MODE_STORAGE_KEY, JSON.stringify(mode));
      const width = resolveSidebarModeMinimumWidth(mode, { full: 0, compact: 0 }, 16);
      await using screen = await render(
        <SidebarProvider>
          <div style={{ width }}>
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>,
      );
      const input = screen.container.querySelector<HTMLInputElement>(
        '[aria-label="Search threads"]',
      )!;
      const style = getComputedStyle(input);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = style.font;
      const placeholder = Math.ceil(context.measureText(input.placeholder).width);
      const room =
        input.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight);
      expect(room, `${mode} at ${width}px`).toBeGreaterThanOrEqual(placeholder);

      await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "lead");
      const clear = screen.container.querySelector('[aria-label="Clear thread search"]')!;
      const row = screen.container.querySelector("[data-sidebar-mode-switch]")!.parentElement!;
      expect(clear.getBoundingClientRect().right).toBeLessThanOrEqual(
        row.getBoundingClientRect().right,
      );
      expect(input.clientWidth, `${mode} typing room`).toBeGreaterThan(0);
    }
  });
});

describe("quiet cue on the view not shown", () => {
  it("marks Inbox while in Agents when an Inbox thread is working, then when one needs you", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    const { update } = mockApp([shell("plain-thread", false), shell("lead-agent", true)]);
    await using screen = await render(sidebar);
    const cue = () =>
      segment(screen.container, "inbox")
        .querySelector("[data-mode-cue]")
        ?.getAttribute("data-mode-cue") ?? null;
    expect(cue()).toBeNull();
    await act(() => update("plain-thread", (thread) => ({ ...thread, runtime: running })));
    await vi.waitFor(() => expect(cue()).toBe("working"));
    expect(segment(screen.container, "inbox").getAttribute("aria-label")).toBe("Inbox (1 working)");
    await act(() => update("plain-thread", (thread) => ({ ...thread, hasPendingUserInput: true })));
    await vi.waitFor(() => expect(cue()).toBe("attention"));
    expect(segment(screen.container, "agents").querySelector("[data-mode-cue]")).toBeNull();
  });

  it("marks Agents while in Inbox when an agent asks for approval", async () => {
    using _storage = sidebarStorage();
    mockApp([
      shell("plain-thread", false),
      shell("lead-agent", true, { hasPendingApprovals: true }),
    ]);
    await using screen = await render(sidebar);
    expect(
      segment(screen.container, "agents")
        .querySelector("[data-mode-cue]")
        ?.getAttribute("data-mode-cue"),
    ).toBe("attention");
    expect(segment(screen.container, "agents").getAttribute("aria-label")).toBe(
      "Agents (1 need you)",
    );
  });
});

describe("SidebarModeSwitch", () => {
  it("names each view and calls back only for the other one", async () => {
    const onModeChange = vi.fn();
    await using screen = await render(
      <SidebarModeSwitch
        mode="inbox"
        onModeChange={onModeChange}
        activity={{ inbox: { attention: 0, working: 0 }, agents: { attention: 0, working: 0 } }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Inbox" }));
    expect(onModeChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(onModeChange).toHaveBeenCalledWith("agents");
    await expect.element(page.getByRole("group", { name: "Sidebar view" })).toBeInTheDocument();
  });
});

describe("ThreadAgentRow", () => {
  it("Move to Inbox untags, then unpins, and forgets the agent's place and hiding", async () => {
    using storage = sidebarStorage();
    storage.set(SIDEBAR_MODE_STORAGE_KEY, '"agents"');
    const agent = shell("lead-agent", true);
    storage.set(AGENT_ORDER_STORAGE_KEY, JSON.stringify([keyOf("lead-agent"), keyOf("other")]));
    storage.set(HIDDEN_AGENTS_STORAGE_KEY, JSON.stringify([keyOf("lead-agent"), keyOf("other")]));
    storage.set(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY, "true");
    const { sent } = mockApp([agent]);
    await using screen = await render(
      <>
        {sidebar}
        <ThreadAgentRow environmentId={environmentId} threadId={agent.id} />
      </>,
    );
    expect(rowOf(screen.container, "lead-agent")).toBeDefined();
    await expect.element(screen.getByText("Agent", { exact: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Move to Inbox", exact: true }));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toEqual([
      { command: "setTag", threadId: agent.id, tagged: false },
      { command: "unpin", threadId: agent.id },
    ]);
    await vi.waitFor(() => expect(rowOf(screen.container, "lead-agent")).toBeUndefined());
    expect(JSON.parse(localStorage.getItem(AGENT_ORDER_STORAGE_KEY)!)).toEqual([keyOf("other")]);
    expect(JSON.parse(localStorage.getItem(HIDDEN_AGENTS_STORAGE_KEY)!)).toEqual([keyOf("other")]);
    await switchTo(screen.container, "inbox");
    expect(rowOf(screen.container, "lead-agent")).toBeDefined();
  });

  it("disables Move to Inbox without operate access", async () => {
    const agent = shell("lead-agent", true);
    vi.mocked(useThreadShell).mockReturnValue(agent);
    vi.mocked(useEnvironmentScope).mockReturnValue(false);
    await using screen = await render(
      <ThreadAgentRow environmentId={environmentId} threadId={agent.id} />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Move to Inbox", exact: true }))
      .toBeDisabled();
  });

  it("renders nothing for a plain thread", async () => {
    vi.mocked(useThreadShell).mockReturnValue(shell("plain-thread", false));
    await using screen = await render(
      <ThreadAgentRow environmentId={environmentId} threadId={ThreadId.make("plain-thread")} />,
    );
    expect(screen.container.textContent).toBe("");
  });
});
