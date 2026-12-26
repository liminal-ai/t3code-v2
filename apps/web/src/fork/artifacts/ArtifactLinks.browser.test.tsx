import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import ChatMarkdown from "~/components/ChatMarkdown";
import { ToastProvider } from "~/components/ui/toast";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";
import { render } from "../../../test/render";
import {
  createFakeArtifactsClient,
  STORAGE_PATH,
  TEST_ENVIRONMENT_ID,
  TEST_PROJECT_ID,
} from "./artifacts.testkit";
import { ArtifactsHomeContext, type ArtifactsHome } from "./ArtifactsHome";
import { ArtifactsWorkspaceModal } from "./ArtifactsWorkspaceModal";
import { resetArtifactsStore } from "./artifactsStore";
import { PromoteToArtifactsButton } from "./PromoteToArtifactsButton";

const PATRICK = ThreadId.make("thread-patrick");
const home: ArtifactsHome = {
  environmentId: TEST_ENVIRONMENT_ID,
  projectId: TEST_PROJECT_ID,
  projectName: "Family",
  threadId: PATRICK,
  threadTitle: "Patrick",
};

const REPLY =
  "I kept the [Packing checklist](t3-artifact://art_travel_packing_md) current, " +
  "rewrote [the drive plan](t3-artifact://path%3Atravel%2Fdrive%20plan.md), " +
  "and retired [Old plan](t3-artifact://art_gone).";

const dialog = () => page.getByRole("dialog", { name: "Artifacts" });
const heading = (name: string) => page.getByRole("heading", { level: 1, name });
const library = () => page.getByRole("complementary", { name: "Artifact library" });
const showLibrary = () => page.getByRole("button", { name: "Show library" });

async function setup() {
  await page.viewport(1300, 900);
  resetArtifactsStore();
  const fake = createFakeArtifactsClient([
    { path: "travel/packing.md", title: "Packing checklist", content: "# Packing\n\n- [ ] Hats" },
    {
      path: "travel/drive plan.md",
      title: "Drive plan",
      content: "# The drive\n",
      untracked: true,
    },
    {
      path: "travel/old-route.md",
      title: "Old route",
      content: "# Old route\n\n- [ ] Take the coast road\n",
      archivedAt: "2026-12-24T12:00:00.000Z",
    },
  ]);
  const client = forkArtifactsEnvironment.provideClient(() => fake.client);
  const registry = AtomRegistry.make();
  return {
    fake,
    registry,
    [Symbol.dispose]: () => {
      client[Symbol.dispose]();
      resetArtifactsStore();
    },
  };
}

function Thread(props: { readonly registry: AtomRegistry.AtomRegistry; readonly text?: string }) {
  return (
    <RegistryContext value={props.registry}>
      <ArtifactsHomeContext value={home}>
        <div data-testid="conversation" style={{ height: 320, overflow: "auto" }}>
          <div style={{ height: 1200 }}>Earlier conversation</div>
          <ChatMarkdown text={props.text ?? REPLY} cwd={undefined} isStreaming={false} />
          <div style={{ height: 1200 }} />
        </div>
        <PromoteToArtifactsButton threadRef={null} attachmentId="att_menu" title="Menu page" />
      </ArtifactsHomeContext>
      <ArtifactsWorkspaceModal />
    </RegistryContext>
  );
}

describe("t3-artifact links in chat", () => {
  it("opens the exact artifact and closes back to the same place in the chat", async () => {
    using env = await setup();
    await using _screen = await render(<Thread registry={env.registry} />);
    const conversation = page.getByTestId("conversation").element();
    const chip = page.getByRole("button", { name: "Artifact, Packing checklist" });
    await expect.element(chip).toBeVisible();
    conversation.scrollTop = 1000;

    await chip.click();
    await expect.element(dialog()).toBeVisible();
    await expect.element(heading("Packing")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(conversation.scrollTop).toBe(1000);
    await expect.element(chip).toHaveFocus();
  });

  it("opens focused on the artifact, marked as an artifact and not a project file", async () => {
    using env = await setup();
    await using _screen = await render(<Thread registry={env.registry} />);
    const chip = page.getByRole("button", { name: "Artifact, Packing checklist" });
    await userEvent.hover(chip);
    await expect.element(page.getByText("Artifact in Family · travel/packing.md")).toBeVisible();

    await chip.click();
    await expect.element(heading("Packing")).toBeVisible();
    expect(library().elements()).toHaveLength(0);
    await expect.element(showLibrary()).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(page.getByText("Artifact · Family / travel", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("travel/packing.md", { exact: true })).toBeVisible();
  });

  it("decodes percent-encoded path keys", async () => {
    using env = await setup();
    await using _screen = await render(<Thread registry={env.registry} />);
    const chip = page.getByRole("button", { name: "Artifact, the drive plan" });
    await chip.click();
    await expect.element(heading("The drive")).toBeVisible();
  });

  it("copies a reply with its artifact links as the Markdown the agent wrote", async () => {
    using env = await setup();
    await using screen = await render(<Thread registry={env.registry} />);
    await expect
      .element(page.getByRole("button", { name: "Artifact, Packing checklist" }))
      .toHaveAttribute(
        "data-markdown-copy",
        "[Packing checklist](t3-artifact://art_travel_packing_md)",
      );
    const paragraph = screen.container.querySelector("p:has([data-markdown-copy])")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(REPLY);
  });

  it("shows a deleted artifact calmly as missing", async () => {
    using env = await setup();
    await using _screen = await render(<Thread registry={env.registry} />);
    const missing = page.getByText("Old plan · missing");
    await expect.element(missing).toBeVisible();
    expect(page.getByRole("button", { name: "Artifact, Old plan" }).elements()).toHaveLength(0);
  });
});

describe("t3-artifact links to archived artifacts", () => {
  const ARCHIVED_REPLY = "We dropped [Old route](t3-artifact://art_travel_old_route_md) for now.";
  const archivedChip = () => page.getByRole("button", { name: "Archived artifact, Old route" });

  it("checks archived artifacts only when the active library misses", async () => {
    using env = await setup();
    await using _screen = await render(
      <Thread
        registry={env.registry}
        text="See [Packing checklist](t3-artifact://art_travel_packing_md)."
      />,
    );
    await expect
      .element(page.getByRole("button", { name: "Artifact, Packing checklist" }))
      .toBeVisible();
    expect(env.fake.callsTo("list")).toHaveLength(1);
    expect(env.fake.callsTo("list")[0]!.input).not.toHaveProperty("status");
  });

  it("stays clickable, opens focused and read only, and shows it in Archived", async () => {
    using env = await setup();
    await using _screen = await render(<Thread registry={env.registry} text={ARCHIVED_REPLY} />);
    const chip = archivedChip();
    await expect.element(chip).toBeVisible();
    await expect
      .element(chip)
      .toHaveAttribute("data-markdown-copy", "[Old route](t3-artifact://art_travel_old_route_md)");
    expect(page.getByText(/· missing/).elements()).toHaveLength(0);
    await userEvent.hover(chip);
    await expect
      .element(page.getByText("Archived artifact in Family · travel/old-route.md"))
      .toBeVisible();

    await chip.click();
    await expect.element(heading("Old route")).toBeVisible();
    expect(library().elements()).toHaveLength(0);
    await expect.element(page.getByText("Archived artifact · Family / travel")).toBeVisible();
    await expect.element(page.getByText(/^Archived .* · Read only$/)).toBeVisible();
    await expect.element(page.getByText("Take the coast road")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "History" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
    expect(page.getByText(/no longer in Family/).elements()).toHaveLength(0);

    await showLibrary().click();
    await expect.element(library()).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Active library" })).toBeVisible();
    await expect
      .element(library().getByRole("button", { name: /^Old route/ }))
      .toHaveAttribute("aria-current", "true");
  });

  it("opens the latest archived artifact a path link names when several held that path", async () => {
    using env = await setup();
    env.fake.add({
      path: "travel/trip.md",
      title: "First trip plan",
      content: "# First trip plan\n",
      archivedAt: "2026-12-20T12:00:00.000Z",
    });
    env.fake.add({
      path: "travel/trip.md",
      title: "Second trip plan",
      content: "# Second trip plan\n",
      archivedAt: "2026-12-24T12:00:00.000Z",
    });
    await using _screen = await render(
      <Thread
        registry={env.registry}
        text="The [trip plan](t3-artifact://path%3Atravel%2Ftrip.md) is archived."
      />,
    );
    const chip = page.getByRole("button", { name: "Archived artifact, trip plan" });
    await userEvent.hover(chip);
    await expect
      .element(page.getByText("Archived artifact in Family · travel/trip.md"))
      .toBeVisible();
    await chip.click();
    await expect.element(heading("Second trip plan")).toBeVisible();
  });

  it("turns back into an ordinary chip once restored", async () => {
    using env = await setup();
    await using _screen = await render(
      <ToastProvider>
        <Thread registry={env.registry} text={ARCHIVED_REPLY} />
      </ToastProvider>,
    );
    await archivedChip().click();
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    await expect.poll(() => env.fake.callsTo("unarchive")).toHaveLength(1);
    await expect
      .element(page.getByText("Artifact · Family / travel", { exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Artifact, Old route" })).toBeVisible();
    expect(archivedChip().elements()).toHaveLength(0);
  });

  it("shows as missing once deleted for good", async () => {
    using env = await setup();
    await using _screen = await render(<Thread registry={env.registry} text={ARCHIVED_REPLY} />);
    await archivedChip().click();
    await expect.element(heading("Old route")).toBeVisible();
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete permanently…" }).click();
    await page.getByRole("button", { name: "Delete permanently" }).click();
    await expect.poll(() => env.fake.callsTo("delete")).toHaveLength(1);
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    await expect.element(page.getByText("Old route · missing")).toBeVisible();
    expect(archivedChip().elements()).toHaveLength(0);
  });
});

describe("t3-artifact links whose list could not be read", () => {
  const TWO_LINKS =
    "See [Packing checklist](t3-artifact://art_travel_packing_md) and " +
    "[the drive plan](t3-artifact://path%3Atravel%2Fdrive%20plan.md).";
  const chip = (title: string) => page.getByRole("button", { name: `Artifact, ${title}` });
  const notOpened = () => page.getByText("This artifact could not be opened");
  const tryAgain = () => page.getByRole("button", { name: "Try again" });

  it("keeps the links live, and opening one reads the library again", async () => {
    using env = await setup();
    env.fake.failLists("active", true);
    await using _screen = await render(<Thread registry={env.registry} text={TWO_LINKS} />);
    await expect.element(chip("Packing checklist")).toBeVisible();
    await expect.element(chip("the drive plan")).toBeVisible();
    await expect
      .element(chip("Packing checklist"))
      .toHaveAttribute(
        "data-markdown-copy",
        "[Packing checklist](t3-artifact://art_travel_packing_md)",
      );
    expect(page.getByText(/· (missing|unavailable)/).elements()).toHaveLength(0);
    // Both chips read the one list, and nothing reads it again on its own.
    expect(env.fake.callsTo("list")).toHaveLength(1);

    env.fake.failLists("active", false);
    await chip("Packing checklist").click();
    await expect.element(heading("Packing")).toBeVisible();
  });

  it("shows the read error in the library, without server paths, and tries again", async () => {
    using env = await setup();
    env.fake.failLists("active", true, "storage_error");
    await using _screen = await render(<Thread registry={env.registry} text={TWO_LINKS} />);
    await chip("Packing checklist").click();
    await expect.element(dialog()).toBeVisible();
    await expect.element(notOpened()).toBeVisible();
    await expect
      .element(page.getByText("The artifact files could not be read on this server."))
      .toBeVisible();
    expect(dialog().element().textContent).not.toContain(STORAGE_PATH);
    expect(page.getByText(/no longer in Family/).elements()).toHaveLength(0);

    env.fake.failLists("active", false);
    await tryAgain().click();
    await expect.element(heading("Packing")).toBeVisible();
  });

  it("keeps a link to a new artifact live when a later read fails", async () => {
    using env = await setup();
    await using _screen = await render(
      <Thread
        registry={env.registry}
        text="See [Packing checklist](t3-artifact://art_travel_packing_md) and [Hotel](t3-artifact://art_travel_hotel_md)."
      />,
    );
    await expect.element(page.getByText("Hotel · missing")).toBeVisible();

    env.fake.add({ path: "travel/hotel.md", title: "Hotel", content: "# Hotel\n" });
    env.fake.failLists("active", true);
    forkArtifactsEnvironment.refreshProject(env.registry, TEST_ENVIRONMENT_ID, TEST_PROJECT_ID);
    await expect.element(chip("Hotel")).toBeVisible();
    await expect
      .element(chip("Hotel"))
      .toHaveAttribute("data-markdown-copy", "[Hotel](t3-artifact://art_travel_hotel_md)");
    await expect.element(chip("Packing checklist")).toBeVisible();
    expect(page.getByText(/· missing/).elements()).toHaveLength(0);

    env.fake.failLists("active", false);
    await chip("Hotel").click();
    await expect.element(heading("Hotel")).toBeVisible();
  });

  it("opens what a path link names now, not the id a failed read cached", async () => {
    using env = await setup();
    await using _screen = await render(
      <Thread
        registry={env.registry}
        text="See [packing](t3-artifact://path%3Atravel%2Fpacking.md)."
      />,
    );
    await expect.element(chip("packing")).toBeVisible();
    expect(env.fake.callsTo("list")).toHaveLength(1);

    await env.fake.client.move({
      projectId: TEST_PROJECT_ID,
      key: "art_travel_packing_md",
      toPath: "travel/moved-packing.md",
      actor: { kind: "user", label: "User" },
    });
    env.fake.add({
      path: "travel/packing.md",
      title: "Replacement packing",
      content: "# Replacement packing\n",
    });
    env.fake.failLists("active", true);
    forkArtifactsEnvironment.refreshProject(env.registry, TEST_ENVIRONMENT_ID, TEST_PROJECT_ID);
    await expect.poll(() => env.fake.callsTo("list")).toHaveLength(2);
    await expect.element(chip("packing")).toBeVisible();

    env.fake.failLists("active", false);
    await chip("packing").click();
    await expect.element(heading("Replacement packing")).toBeVisible();
    expect(heading("Packing").elements()).toHaveLength(0);
  });

  it("keeps a link live when the archived list fails, and opens it once it reads", async () => {
    using env = await setup();
    env.fake.failLists("archived", true);
    await using _screen = await render(
      <Thread
        registry={env.registry}
        text="We dropped [Old route](t3-artifact://art_travel_old_route_md) for now."
      />,
    );
    await expect.element(chip("Old route")).toBeVisible();
    await expect
      .element(chip("Old route"))
      .toHaveAttribute("data-markdown-copy", "[Old route](t3-artifact://art_travel_old_route_md)");
    expect(page.getByText(/· missing/).elements()).toHaveLength(0);

    await chip("Old route").click();
    await expect.element(notOpened()).toBeVisible();
    await expect.element(page.getByText("The server could not be reached.")).toBeVisible();
    expect(page.getByText(/no longer in Family/).elements()).toHaveLength(0);
    expect(heading("Packing").elements()).toHaveLength(0);

    env.fake.failLists("archived", false);
    await tryAgain().click();
    await expect.element(heading("Old route")).toBeVisible();
    await expect.element(page.getByText(/^Archived .* · Read only$/)).toBeVisible();
  });
});

describe("Save to Artifacts", () => {
  it("promotes a chat attachment into the project library and opens it focused", async () => {
    using env = await setup();
    await using _screen = await render(
      <ToastProvider>
        <Thread registry={env.registry} />
      </ToastProvider>,
    );
    await page.getByRole("button", { name: "Save Menu page to Artifacts" }).click();
    await expect.poll(() => env.fake.callsTo("promote")).toHaveLength(1);
    expect(env.fake.callsTo("promote")[0]!.input).toMatchObject({
      projectId: TEST_PROJECT_ID,
      threadId: PATRICK,
      attachmentId: "att_menu",
      title: "Menu page",
      actor: { kind: "user", threadId: PATRICK },
    });
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect.element(heading("Menu page")).toBeVisible();
    expect(library().elements()).toHaveLength(0);
    await expect.element(showLibrary()).toHaveAttribute("aria-pressed", "false");
  });
});
