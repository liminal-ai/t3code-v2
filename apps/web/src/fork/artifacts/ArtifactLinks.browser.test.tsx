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

function Thread(props: { readonly registry: AtomRegistry.AtomRegistry }) {
  return (
    <RegistryContext value={props.registry}>
      <ArtifactsHomeContext value={home}>
        <div data-testid="conversation" style={{ height: 320, overflow: "auto" }}>
          <div style={{ height: 1200 }}>Earlier conversation</div>
          <ChatMarkdown text={REPLY} cwd={undefined} isStreaming={false} />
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
    await expect.element(page.getByText("Artifact · Family / travel")).toBeVisible();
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
