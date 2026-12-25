import "~/index.css";

import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import ChatMarkdown from "~/components/ChatMarkdown";
import { act, fakeTimers, render } from "../../../test/render";
import { ArtifactsHomeContext } from "./ArtifactsHome";
import { ArtifactsWorkspaceModal } from "./ArtifactsWorkspaceModal";
import { useArtifactsStore } from "./artifactsStore";
import type { ArtifactsHome } from "./openFromApp";
import { AWAY_DELAY_MS, resetSampleChat } from "./sampleChatStore";
import { SampleAgentBar, SampleAgentTurns, sendComposerToSample } from "./SamplePatrickControls";
import { ArtifactsFootRow } from "./ThreadArtifactsRow";

const family = { key: "env:family", name: "Family" };
const patrick = { key: "env:t-patrick", title: "Patrick" };
const groceries = { key: "env:t-groceries", title: "Grocery run" };
const home: ArtifactsHome = {
  project: family,
  thread: patrick,
  readProjectThreads: () => [patrick, groceries],
};

const dialog = () => page.getByRole("dialog", { name: "Artifacts" });
const heading = (name: string) => page.getByRole("heading", { level: 1, name });
const artifactLink = (title: string) => page.getByRole("button", { name: `Artifact, ${title}` });
const sampleReplies = () => page.getByRole("article", { name: "Sample reply" });

function freshStores(): Disposable {
  const empty = () => {
    resetSampleChat();
    useArtifactsStore.setState({
      libraries: {},
      attachments: {},
      threads: {},
      selection: {},
      open: false,
      target: null,
      foregroundThreadKey: null,
    });
  };
  empty();
  return { [Symbol.dispose]: empty };
}

/** Two Family threads; switching shows the other and moves the foreground with it, as routing does. */
function App() {
  const [onPatrick, setOnPatrick] = useState(true);
  return (
    <>
      <nav>
        <button type="button" onClick={() => setOnPatrick(true)}>
          Go to Patrick
        </button>
        <button type="button" onClick={() => setOnPatrick(false)}>
          Go to Grocery run
        </button>
      </nav>
      {onPatrick ? (
        <ArtifactsHomeContext value={home}>
          <PatrickThread />
        </ArtifactsHomeContext>
      ) : (
        <textarea aria-label="Grocery draft" />
      )}
      <ArtifactsWorkspaceModal foregroundThreadKey={onPatrick ? patrick.key : groceries.key} />
    </>
  );
}

function PatrickThread() {
  const prompt = useRef("");
  const composer = useRef(null);
  const [draft, setDraft] = useState("");
  return (
    <>
      <div data-testid="conversation" style={{ height: 320, overflow: "auto" }}>
        <div style={{ height: 1200 }}>Earlier conversation</div>
        <ChatMarkdown
          text="I kept the [Packing checklist](t3-artifact://packing-checklist) up to date, and the [beach umbrella](t3-artifact://beach-umbrella) list too."
          cwd={undefined}
          isStreaming={false}
        />
        <SampleAgentTurns home={home} />
        <div style={{ height: 1200 }} />
      </div>
      <SampleAgentBar home={home} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          prompt.current = draft;
          if (sendComposerToSample(home, prompt, composer, "draft-patrick" as never)) {
            setDraft(prompt.current);
          }
        }}
      >
        <textarea
          aria-label="Message Patrick"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit">Send</button>
      </form>
      <ArtifactsFootRow project={family} thread={patrick} onOpen={() => {}} />
    </>
  );
}

async function renderApp() {
  await page.viewport(1400, 900);
  return render(<App />);
}

describe("artifact links in chat", () => {
  it("opens the linked artifact over the chat and closes back to the same scroll", async () => {
    using _stores = freshStores();
    await using _screen = await renderApp();
    const conversation = page.getByTestId("conversation").element();
    conversation.scrollTop = 900;

    const link = artifactLink("Packing checklist");
    await expect.element(link).toBeVisible();
    await link.click();
    await expect.element(dialog()).toBeVisible();
    await expect.element(heading("Packing checklist")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Thread · 3" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText(/^Shown by/)).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Back to Patrick" }).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(page.getByTestId("conversation").element()).toBe(conversation);
    expect(conversation.scrollTop).toBe(900);
  });

  it("shows a link to an unknown or deleted artifact as missing", async () => {
    using _stores = freshStores();
    await using _screen = await renderApp();
    await expect.element(page.getByText("beach umbrella · missing")).toBeVisible();

    await artifactLink("Packing checklist").click();
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete from project…" }).click();
    await page.getByRole("button", { name: /Delete from Family/ }).click();
    await page.getByRole("button", { name: "Back to Patrick" }).click();

    await expect.element(page.getByText("Packing checklist · missing")).toBeVisible();
    await expect.element(artifactLink("Packing checklist")).not.toBeInTheDocument();
    await page.getByText("Packing checklist · missing").click();
    await expect.element(dialog()).not.toBeInTheDocument();
  });

  it("does not resolve outside a thread that has a library", async () => {
    using _stores = freshStores();
    await using _screen = await render(
      <ChatMarkdown
        text="See the [Packing checklist](t3-artifact://packing-checklist)."
        cwd={undefined}
        isStreaming={false}
      />,
    );
    await expect.element(page.getByText("Packing checklist")).toBeVisible();
    await expect.element(artifactLink("Packing checklist")).not.toBeInTheDocument();
  });
});

describe("Patrick presenting artifacts (sample)", () => {
  it("answers a show request with a durable link and opens it on Patrick's thread", async () => {
    using _stores = freshStores();
    await using _screen = await renderApp();
    await expect
      .element(sampleReplies().nth(0).getByRole("button", { name: "Artifact, Drive itinerary" }))
      .toBeVisible();
    await expect.element(dialog()).not.toBeInTheDocument();

    await userEvent.fill(
      page.getByLabelText("Message Patrick"),
      "Patrick, show me the Florida packing list",
    );
    await page.getByRole("button", { name: "Send" }).click();
    await expect.element(page.getByLabelText("Message Patrick")).toHaveValue("");
    await expect
      .element(page.getByRole("article", { name: "Your sample message" }))
      .toHaveTextContent("Sample simulationPatrick, show me the Florida packing list");

    await expect.element(dialog()).toBeVisible();
    await expect.element(heading("Packing checklist")).toBeVisible();
    await expect.element(page.getByText("Shown by Patrick · sample")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();

    const reply = sampleReplies().nth(1);
    await expect
      .element(reply)
      .toHaveTextContent("PatrickSample replyHere's the Packing checklist.");
    await reply.getByRole("button", { name: "Artifact, Packing checklist" }).click();
    await expect.element(heading("Packing checklist")).toBeVisible();
    await expect.element(page.getByText("Shown by Patrick · sample")).not.toBeInTheDocument();
  });

  it("saves and attaches without opening the library", async () => {
    using _stores = freshStores();
    await using _screen = await renderApp();
    const row = page.getByTestId("thread-details-artifacts-row");
    await expect.element(row).toHaveTextContent("Artifacts3 attached");

    await page
      .getByRole("button", { name: "Simulate: Patrick saves & attaches (no auto-pop)" })
      .click();
    await expect
      .element(sampleReplies().nth(1))
      .toHaveTextContent(
        "PatrickSample replyI updated Trip budget.csv and attached it to this thread.",
      );
    await expect.element(row).toHaveTextContent("Artifacts4 attached");
    await expect.element(dialog()).not.toBeInTheDocument();

    await sampleReplies().nth(1).getByRole("button", { name: "Artifact, Trip budget.csv" }).click();
    await expect.element(heading("Trip budget.csv")).toBeVisible();
    await expect.element(page.getByText(/Updated just now by Patrick/)).toBeVisible();
  });

  it("does not steal focus when the user left Patrick's thread, then or on return", async () => {
    using _stores = freshStores();
    await using _screen = await renderApp();
    const present = page.getByRole("button", { name: "Simulate: Present while away (3s)" });
    await expect.element(present).toBeVisible();
    {
      using _timers = fakeTimers();
      await act(() => (present.element() as HTMLElement).click());
      expect(
        page
          .getByRole("status")
          .getByText(/^Switch to another thread within \ds/)
          .query(),
      ).not.toBeNull();
      await act(() => (page.getByText("Go to Grocery run").element() as HTMLElement).click());
      const draft = page.getByLabelText("Grocery draft").element() as HTMLTextAreaElement;
      draft.focus();
      await act(() => vi.advanceTimersByTime(AWAY_DELAY_MS));
      expect(useArtifactsStore.getState().open).toBe(false);
      expect(document.activeElement).toBe(draft);
      await act(() => (page.getByText("Go to Patrick").element() as HTMLElement).click());
      await act(() => vi.advanceTimersByTime(AWAY_DELAY_MS));
      expect(useArtifactsStore.getState().open).toBe(false);
    }

    const reply = sampleReplies().nth(1);
    await expect.element(reply).toHaveTextContent("PatrickSample replyHere's the Trip Companion.");
    await expect.element(dialog()).not.toBeInTheDocument();
    await reply.getByRole("button", { name: "Artifact, Trip Companion" }).click();
    await expect.element(heading("Trip Companion")).toBeVisible();
  });

  it("presents after the delay when the user stays on Patrick's thread", async () => {
    using _stores = freshStores();
    await using _screen = await renderApp();
    const present = page.getByRole("button", { name: "Simulate: Present while away (3s)" });
    await expect.element(present).toBeVisible();
    {
      using _timers = fakeTimers();
      await act(() => (present.element() as HTMLElement).click());
      await act(() => vi.advanceTimersByTime(AWAY_DELAY_MS));
    }
    await expect.element(heading("Trip Companion")).toBeVisible();
    await expect.element(page.getByText("Shown by Patrick · sample")).toBeVisible();
  });
});
