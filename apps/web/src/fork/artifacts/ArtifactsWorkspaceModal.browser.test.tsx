import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider } from "~/components/ui/toast";
import { render } from "../../../test/render";
import {
  createFakeArtifactsClient,
  STORAGE_PATH,
  TEST_ENVIRONMENT_ID,
  TEST_PROJECT_ID,
  type FakeArtifactSeed,
} from "./artifacts.testkit";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";
import type { ArtifactsHome } from "./ArtifactsHome";
import { ArtifactsWorkspaceModal } from "./ArtifactsWorkspaceModal";
import {
  openArtifacts,
  presentArtifact,
  resetArtifactsStore,
  setForegroundThread,
  useArtifactsStore,
} from "./artifactsStore";
import { ArtifactsFootRow } from "./ThreadArtifactsRow";

const PATRICK = ThreadId.make("thread-patrick");
const home: ArtifactsHome = {
  environmentId: TEST_ENVIRONMENT_ID,
  projectId: TEST_PROJECT_ID,
  projectName: "Family",
  threadId: PATRICK,
  threadTitle: "Patrick",
};

const LIBRARY: readonly FakeArtifactSeed[] = [
  {
    path: "travel/florida/drive.md",
    title: "Drive itinerary",
    description: "Day by day, with stops",
    content: "# The drive to Florida\n\n- [ ] Gas up\n- [x] Pack snacks\n",
    updatedAt: "2026-12-22T00:00:00.000Z",
  },
  {
    path: "travel/florida/companion",
    title: "Trip Companion",
    description: "Live map and packing list",
    siteFiles: { "index.html": "<h1>Companion</h1>", "css/site.css": "h1{color:teal}" },
    updatedAt: "2026-12-23T00:00:00.000Z",
  },
  {
    path: "travel/florida/budget.csv",
    title: "Trip budget",
    content: "Item,Cost\nHotel,200\nGas,85\n",
    updatedAt: "2026-12-21T00:00:00.000Z",
  },
  {
    path: "travel/cabin/notes.txt",
    title: "Cabin notes",
    content: "Bring firewood.",
    updatedAt: "2026-12-10T00:00:00.000Z",
  },
  { path: "photos/beach.png", title: "Beach photo", updatedAt: "2026-12-05T00:00:00.000Z" },
  {
    path: "data/plan.json",
    title: "Plan data",
    content: '{"days":3}',
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  {
    path: "files/route.gpx",
    title: "Route.gpx",
    content: "<gpx/>",
    updatedAt: "2026-11-30T00:00:00.000Z",
    revision: "dirty:5e1f",
  },
  {
    path: "groceries.md",
    title: "Grocery list",
    content: "- [ ] Milk\n- [ ] Eggs\n",
    updatedAt: "2026-12-24T00:00:00.000Z",
  },
];

const dialog = () => page.getByRole("dialog", { name: "Artifacts" });
const heading = (name: string | RegExp) => page.getByRole("heading", { level: 1, name });
const rows = () =>
  Array.from(document.querySelectorAll("[data-artifact-row]"), (row) =>
    row.getAttribute("data-artifact-row"),
  );
const position = () => page.getByLabelText("Position in list");
const task = (label: string) =>
  page.getByRole("listitem").filter({ hasText: label }).getByRole("checkbox");
const moreActions = () => page.getByRole("button", { name: "More actions" });
const library = () => page.getByRole("complementary", { name: "Artifact library" });
const showLibrary = () => page.getByRole("button", { name: "Show library" });
const hideLibrary = () => page.getByRole("button", { name: "Hide library" });
const archivedRow = () => library().getByRole("button", { name: /^Archived\s?\d+$/ });
const activeLists = (fake: ReturnType<typeof createFakeArtifactsClient>) =>
  fake.callsTo("list").filter((call) => (call.input as { status?: string }).status !== "archived");

function openLibrary(artifactKey: string | null = null, threadTitle = "Patrick") {
  openArtifacts({ ...home, threadTitle, artifactKey, presentedBy: null });
}

function browseLibrary(artifactKey: string) {
  openArtifacts({ ...home, artifactKey, presentedBy: null, openMode: "browse" });
}

async function setup(seeds = LIBRARY, width = 1400, height = 900) {
  await page.viewport(width, height);
  resetArtifactsStore();
  const fake = createFakeArtifactsClient(seeds);
  const client = forkArtifactsEnvironment.provideClient(() => fake.client);
  const registry = AtomRegistry.make();
  const wrap = (ui: ReactNode) => <RegistryContext value={registry}>{ui}</RegistryContext>;
  return {
    fake,
    registry,
    wrap,
    [Symbol.dispose]: () => {
      client[Symbol.dispose]();
      resetArtifactsStore();
    },
  };
}

function ChatWithLibrary() {
  return (
    <>
      <div data-testid="conversation" style={{ height: 300, overflow: "auto" }}>
        <div style={{ height: 3000 }}>Conversation</div>
      </div>
      <textarea aria-label="Draft" />
      <ArtifactsFootRow home={home} />
      <ArtifactsWorkspaceModal />
    </>
  );
}

describe("opening the project library", () => {
  it("opens over the chat and closes back to the same scroll, draft and focus", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ChatWithLibrary />));
    const conversation = page.getByTestId("conversation").element();
    conversation.scrollTop = 1200;
    await userEvent.fill(page.getByLabelText("Draft"), "Half-written reply");
    const row = page.getByTestId("thread-details-artifacts-row");
    await expect.element(row).toHaveTextContent("Artifacts8");
    expect(row.element().textContent).not.toMatch(/attached/i);

    await row.click();
    await expect.element(dialog()).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Back to Patrick" })).toBeVisible();
    await expect.element(library()).toBeVisible();
    await expect.element(hideLibrary()).toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("8 artifacts")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(page.getByTestId("conversation").element()).toBe(conversation);
    expect(conversation.scrollTop).toBe(1200);
    await expect.element(page.getByLabelText("Draft")).toHaveValue("Half-written reply");
    await expect.element(row).toHaveFocus();
  });

  it("is one project library, with no thread switch and no attach or detach", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await expect.element(heading("Grocery list")).toBeVisible();
    const text = dialog().element().textContent ?? "";
    expect(text).not.toMatch(/\bThread\b|\bAttach|\bDetach|attached/i);
    expect(page.getByRole("button", { name: /^Project/ }).elements()).toHaveLength(0);
    await moreActions().click();
    await expect.element(page.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    expect(
      page
        .getByRole("menuitem")
        .elements()
        .map((item) => item.textContent),
    ).not.toContainEqual(expect.stringMatching(/Attach|Detach/));
  });
});

describe("navigating the library", () => {
  it("arranges by folders or recent and filters by title, path, and description", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await expect.element(heading("Grocery list")).toBeVisible();
    expect(rows()).toEqual(["Grocery list"]);
    await page.getByRole("button", { name: /^travel/ }).click();
    await page.getByRole("button", { name: /^florida/ }).click();
    expect(rows()).toEqual(["Drive itinerary", "Trip budget", "Trip Companion", "Grocery list"]);

    await page.getByRole("button", { name: "Recent" }).click();
    await expect
      .poll(rows)
      .toEqual([
        "Grocery list",
        "Trip Companion",
        "Drive itinerary",
        "Trip budget",
        "Cabin notes",
        "Beach photo",
        "Plan data",
        "Route.gpx",
      ]);

    const search = page.getByRole("textbox", { name: "Find an artifact" });
    await userEvent.fill(search, "packing");
    await expect.element(page.getByText("1 of 8 match")).toBeVisible();
    expect(rows()).toEqual(["Trip Companion"]);
    await userEvent.fill(search, "cabin");
    await expect.poll(rows).toEqual(["Cabin notes"]);
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect.poll(rows).toHaveLength(8);
  });

  it("replaces the document in one click and steps with buttons and arrow keys", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await page.getByRole("button", { name: "Recent" }).click();
    await expect.element(position()).toHaveTextContent("1 / 8");

    await page.getByRole("button", { name: /^Drive itinerary/ }).click();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    await expect.element(page.getByText("Day by day, with stops")).toBeVisible();
    await expect.element(position()).toHaveTextContent("3 / 8");

    await page.getByRole("button", { name: "Next artifact" }).click();
    await expect.element(heading("Trip budget")).toBeVisible();
    await expect.element(page.getByRole("cell", { name: "Hotel" })).toBeVisible();
    await page.getByRole("main", { name: "Trip budget" }).element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(heading("Cabin notes")).toBeVisible();
    await expect.element(page.getByText("Bring firewood.")).toBeVisible();
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    await expect.element(heading("The drive to Florida")).toBeVisible();
    await page.getByRole("button", { name: "Previous artifact" }).click();
    await expect.element(heading("Trip Companion")).toBeVisible();
  });

  it("hides the library and widens the stage on request", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await expect.element(heading("Grocery list")).toBeVisible();
    const narrowWidth = dialog().element().getBoundingClientRect().width;
    await page.getByRole("button", { name: "Full width" }).click();
    await expect
      .poll(() => dialog().element().getBoundingClientRect().width)
      .toBeGreaterThan(narrowWidth);
    await page.getByRole("button", { name: "Hide library" }).click();
    await expect
      .element(page.getByRole("complementary", { name: "Artifact library" }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Show library" }).click();
    await expect
      .element(page.getByRole("complementary", { name: "Artifact library" }))
      .toBeVisible();
  });

  it("keeps the unsaved edit while the library opens and closes", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_cabin_notes_txt");
    await expect.element(heading("Cabin notes")).toBeVisible();
    await page.getByRole("button", { name: "Edit" }).click();
    const editor = page.getByLabelText("Edit Cabin notes");
    await userEvent.fill(editor, "Bring firewood and matches.");
    await showLibrary().click();
    await expect.element(library()).toBeVisible();
    await expect.element(editor).toHaveValue("Bring firewood and matches.");
    await hideLibrary().click();
    await expect.element(library()).not.toBeInTheDocument();
    await expect.element(editor).toHaveValue("Bring firewood and matches.");
  });

  it("marks an artifact whose files changed on disk", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary("art_files_route_gpx");
    await expect.element(heading("Route.gpx")).toBeVisible();
    await expect.element(page.getByText("Edited on disk")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Download" })).toBeVisible();
    await page.getByRole("button", { name: "Grocery list" }).click();
    await expect.element(heading("Grocery list")).toBeVisible();
    expect(page.getByText("Edited on disk").elements()).toHaveLength(0);
  });
});

describe("reading position", () => {
  const prose =
    "The coast road bends past salt marsh and shuttered fruit stands, and the light goes " +
    "copper over the water long before anyone thinks to stop for dinner. ";
  const LONG_READ: readonly FakeArtifactSeed[] = [
    {
      path: "travel/long-read.md",
      title: "Long read",
      content: `# Long read\n\n${Array.from(
        { length: 24 },
        (_, index) => `## Leg ${index + 1}\n\n${prose.repeat(4)}\n\n${prose.repeat(3)}\n`,
      ).join("\n")}`,
    },
  ];
  const stage = () => page.getByRole("main").element() as HTMLElement;
  const topOf = (target: Element | Range) =>
    target.getBoundingClientRect().top - stage().getBoundingClientRect().top;
  const offsetOf = (name: string) => topOf(page.getByRole("heading", { level: 2, name }).element());
  const settle = async () => {
    const popup = dialog().element() as HTMLElement;
    await expect
      .poll(() => popup.getBoundingClientRect().height - popup.offsetHeight, {
        message: "the dialog finished opening",
      })
      .toBe(0);
    await document.fonts.ready;
  };
  const scrollTo = async (name: string, below: number) => {
    await settle();
    stage().scrollTop += offsetOf(name) + below;
  };
  const scrollNearTop = async (target: Element, below: number) => {
    stage().style.overflowAnchor = "none";
    await settle();
    stage().scrollTop += topOf(target) + below;
  };
  const offsetsAcrossToggle = async (tracked: () => Element | Range) => {
    const before = topOf(tracked());
    await showLibrary().click();
    await expect.element(library()).toBeVisible();
    const shown = topOf(tracked());
    await hideLibrary().click();
    await expect.element(library()).not.toBeInTheDocument();
    return { before, shown, hidden: topOf(tracked()) };
  };
  const expectHeld = (offsets: { before: number; shown: number; hidden: number }) => {
    for (const after of [offsets.shown, offsets.hidden]) {
      expect(Math.abs(after - offsets.before), JSON.stringify(offsets)).toBeLessThanOrEqual(8);
    }
  };
  const filler = `${prose.repeat(6)}\n\n`.repeat(8);

  it("keeps the same line on screen when the library opens and closes", async () => {
    using env = await setup(LONG_READ, 1400, 900);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_long_read_md");
    await expect.element(heading("Long read")).toBeVisible();
    await scrollTo("Leg 12", 6);
    const scrollTop = stage().scrollTop;
    const offset = offsetOf("Leg 12");
    expect(scrollTop).toBeGreaterThan(0);

    await showLibrary().click();
    await expect.element(library()).toBeVisible();
    expect(stage().scrollTop).toBe(scrollTop);
    expect(offsetOf("Leg 12")).toBeCloseTo(offset, 0);

    await hideLibrary().click();
    await expect.element(library()).not.toBeInTheDocument();
    expect(stage().scrollTop).toBe(scrollTop);
    expect(offsetOf("Leg 12")).toBeCloseTo(offset, 0);
  });

  it("keeps the heading at the top when the library rewraps the text", async () => {
    using env = await setup(LONG_READ, 860, 700);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_long_read_md");
    await expect.element(heading("Long read")).toBeVisible();
    // Chromium's own scroll anchoring would hide a regression; Safari has none.
    stage().style.overflowAnchor = "none";
    await scrollTo("Leg 9", 0);
    const height = stage().scrollHeight;

    await showLibrary().click();
    await expect.element(library()).toBeVisible();
    expect(stage().scrollHeight, "the text rewrapped").toBeGreaterThan(height + 100);
    expect(Math.abs(offsetOf("Leg 9"))).toBeLessThanOrEqual(24);

    await hideLibrary().click();
    await expect.element(library()).not.toBeInTheDocument();
    expect(Math.abs(offsetOf("Leg 9"))).toBeLessThanOrEqual(24);
  });

  it("keeps a nested list's parent item in place when it rewraps", async () => {
    const parent = Array.from({ length: 6 }, (_, index) => `Sentence ${index + 1}. ${prose}`);
    using env = await setup(
      [
        {
          path: "travel/lists.md",
          title: "Lists",
          content: `# Lists\n\n${filler}- Nested parent. ${parent.join("")}\n  - Child item\n\n${filler}`,
        },
      ],
      860,
      700,
    );
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_lists_md");
    await expect.element(heading("Lists")).toBeVisible();
    const item = () =>
      Array.from(stage().querySelectorAll("li")).find((li) =>
        li.textContent?.startsWith("Nested parent."),
      )!;
    await scrollNearTop(item(), 6);
    const offsets = await offsetsAcrossToggle(item);
    expect(offsets.before).toBeCloseTo(-6, 0);
    expectHeld(offsets);
  });

  it("keeps the first word on screen inside a long paragraph when it rewraps", async () => {
    const sentences = Array.from({ length: 40 }, (_, index) =>
      index === 9 ? `**Sentence 10.** ${prose}` : `Sentence ${index + 1}. ${prose}`,
    );
    using env = await setup(
      [
        {
          path: "travel/paragraph.md",
          title: "Paragraph",
          content: `# Paragraph\n\n${filler}${sentences.join("")}\n\n${filler}`,
        },
      ],
      860,
      700,
    );
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_paragraph_md");
    await expect.element(heading("Paragraph")).toBeVisible();
    const marker = () =>
      Array.from(stage().querySelectorAll("strong")).find(
        (strong) => strong.textContent === "Sentence 10.",
      )!;
    await scrollNearTop(marker(), 2);
    const top = stage().getBoundingClientRect().top;
    const caret = document.caretPositionFromPoint(
      marker().parentElement!.getBoundingClientRect().left + 2,
      top + 4,
    )!;
    expect(caret.offsetNode).toBeInstanceOf(Text);
    const firstVisible = () => {
      const range = document.createRange();
      range.setStart(caret.offsetNode, caret.offset);
      range.setEnd(caret.offsetNode, caret.offset + 1);
      return range;
    };
    const offsets = await offsetsAcrossToggle(firstVisible);
    expect(offsets.before).toBeLessThan(0);
    expectHeld(offsets);
  });
});

describe("files edited on disk outside T3", () => {
  const GROCERIES = "art_groceries_md";

  it("shows the disk edit when the library is closed and opened again", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary(GROCERIES);
    await expect.element(heading("Grocery list")).toBeVisible();
    await expect.element(task("Milk")).toBeVisible();
    expect(page.getByText("Edited on disk").elements()).toHaveLength(0);
    expect(activeLists(env.fake)).toHaveLength(1);

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    env.fake.editOnDisk(GROCERIES, "- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n", "dirty:b7ead");

    openLibrary(GROCERIES);
    await expect.element(task("Bread")).toBeVisible();
    await expect.element(page.getByText("Edited on disk")).toBeVisible();
    expect(activeLists(env.fake)).toHaveLength(2);
  });

  it("shows the disk edit on first open after the thread's artifacts row loaded the library", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ChatWithLibrary />));
    const row = page.getByTestId("thread-details-artifacts-row");
    await expect.element(row).toHaveTextContent("Artifacts8");
    env.fake.editOnDisk(GROCERIES, "- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n", "dirty:b7ead");

    openLibrary(GROCERIES);
    await expect.element(task("Bread")).toBeVisible();
    await expect.element(page.getByText("Edited on disk")).toBeVisible();
  });

  it("keeps switching between artifacts cached while the library stays open", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary("art_travel_florida_budget_csv");
    await page.getByRole("button", { name: "Recent" }).click();
    await expect.element(heading("Trip budget")).toBeVisible();
    await page.getByRole("button", { name: "Next artifact" }).click();
    await expect.element(heading("Cabin notes")).toBeVisible();
    const lists = env.fake.callsTo("list").length;
    const gets = env.fake.callsTo("get").length;
    await page.getByRole("button", { name: "Previous artifact" }).click();
    await expect.element(heading("Trip budget")).toBeVisible();
    await page.getByRole("button", { name: "Next artifact" }).click();
    await expect.element(heading("Cabin notes")).toBeVisible();
    expect(env.fake.callsTo("list")).toHaveLength(lists);
    expect(env.fake.callsTo("get")).toHaveLength(gets);
  });
});

describe("a link to an artifact that is gone", () => {
  it("says so calmly and shows the most recent artifact instead", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary("art_deleted_long_ago");
    await expect
      .element(page.getByText("That artifact is no longer in Family. Showing the most recent one."))
      .toBeVisible();
    await expect.element(heading("Grocery list")).toBeVisible();
    await page.getByRole("button", { name: "Recent" }).click();
    await page.getByRole("button", { name: /^Drive itinerary/ }).click();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    expect(page.getByText(/no longer in Family/).elements()).toHaveLength(0);
  });
});

describe("a library whose list cannot be read", () => {
  it("shows the read error, without server paths, and tries again", async () => {
    using env = await setup();
    env.fake.failLists("active", true, "storage_error");
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await expect.element(page.getByText("The artifact library could not be loaded")).toBeVisible();
    await expect
      .element(page.getByText("The artifact files could not be read on this server."))
      .toBeVisible();
    expect(dialog().element().textContent).not.toContain(STORAGE_PATH);
    expect(page.getByText("Nothing here yet").elements()).toHaveLength(0);

    env.fake.failLists("active", false);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(heading("Grocery list")).toBeVisible();
  });
});

describe("editing", () => {
  it("saves a ticked checklist item against the revision it read", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_groceries_md");
    const milk = task("Milk");
    await expect.element(milk).not.toBeChecked();
    const revision = env.fake.summary("art_groceries_md").revision;
    await milk.click();
    await expect.poll(() => env.fake.callsTo("update")).toHaveLength(1);
    expect(env.fake.callsTo("update")[0]!.input).toMatchObject({
      key: "art_groceries_md",
      content: "- [x] Milk\n- [ ] Eggs\n",
      expectedRevision: revision,
    });
    await expect.element(milk).toBeChecked();
  });

  it("saves an artifact edited on disk against its dirty revision", async () => {
    using env = await setup([
      { path: "notes/todo.md", content: "- [ ] Call\n", revision: "dirty:9a1c" },
    ]);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_notes_todo_md");
    await expect.element(page.getByText("Edited on disk")).toBeVisible();
    await task("Call").click();
    await expect.poll(() => env.fake.callsTo("update")).toHaveLength(1);
    expect(env.fake.callsTo("update")[0]!.input).toMatchObject({
      content: "- [x] Call\n",
      expectedRevision: "dirty:9a1c",
    });
  });

  it("shows a calm conflict when the artifact moved on, and reloads or retries", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_groceries_md");
    await expect.element(task("Eggs")).toBeVisible();
    const elsewhere = env.fake.editElsewhere(
      "art_groceries_md",
      "- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n",
    );
    await task("Eggs").click();
    await expect
      .element(page.getByRole("alert").filter({ hasText: "This changed while you were editing." }))
      .toBeVisible();
    await expect.element(task("Eggs")).not.toBeChecked();

    await page.getByRole("button", { name: "Retry with my version" }).click();
    await expect.poll(() => env.fake.callsTo("update")).toHaveLength(2);
    expect(env.fake.callsTo("update")[1]!.input).toMatchObject({
      content: "- [ ] Milk\n- [x] Eggs\n",
      expectedRevision: elsewhere.revision,
    });
    await expect.element(task("Eggs")).toBeChecked();

    env.fake.editElsewhere("art_groceries_md", "- [ ] Bread\n");
    await task("Milk").click();
    await page.getByRole("button", { name: "Reload" }).click();
    await expect.element(task("Bread")).toBeVisible();
    expect(task("Milk").elements()).toHaveLength(0);
  });

  it("keeps a truncated Markdown preview read only", async () => {
    using env = await setup([
      { path: "travel/packing.md", content: "- [ ] Sunscreen\n", truncated: true },
    ]);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_packing_md");
    await expect.element(page.getByText(/Showing the first part of a large file/)).toBeVisible();
    await expect.element(task("Sunscreen")).toBeDisabled();
    expect(page.getByRole("button", { name: "Edit" }).elements()).toHaveLength(0);
    await task("Sunscreen").click({ force: true });
    await expect.element(task("Sunscreen")).not.toBeChecked();
    expect(env.fake.callsTo("update")).toHaveLength(0);
  });

  it("saves a draft against the revision it was opened at, after a live update", async () => {
    using env = await setup([
      {
        path: "travel/cabin/notes.txt",
        title: "Cabin notes",
        content: "Bring firewood.",
        revision: "rev-1",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ]);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_cabin_notes_txt");
    await expect.element(page.getByText("Bring firewood.")).toBeVisible();
    await page.getByRole("button", { name: "Edit" }).click();
    const editor = page.getByRole("textbox", { name: "Edit Cabin notes" });
    await userEvent.fill(editor, "Bring firewood and matches.");

    const gets = env.fake.callsTo("get").length;
    const agent = env.fake.editElsewhere("art_travel_cabin_notes_txt", "Bring firewood and a saw.");
    forkArtifactsEnvironment.handleEvent(env.registry, TEST_ENVIRONMENT_ID, {
      type: "changed",
      projectId: TEST_PROJECT_ID,
      reason: "updated",
    });
    await expect.element(page.getByText("Updated just now")).toBeVisible();
    await expect.poll(() => env.fake.callsTo("get").length).toBeGreaterThan(gets);
    await expect.element(editor).toHaveValue("Bring firewood and matches.");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => env.fake.callsTo("update")).toHaveLength(1);
    expect(env.fake.callsTo("update")[0]!.input).toMatchObject({
      content: "Bring firewood and matches.",
      expectedRevision: "rev-1",
    });
    await expect
      .element(page.getByRole("alert").filter({ hasText: "This changed while you were editing." }))
      .toBeVisible();
    expect(env.fake.summary("art_travel_cabin_notes_txt").revision).toBe(agent.revision);

    await page.getByRole("button", { name: "Reload" }).click();
    await expect.element(page.getByText("Bring firewood and a saw.")).toBeVisible();
    expect(page.getByRole("textbox", { name: "Edit Cabin notes" }).elements()).toHaveLength(0);
  });

  it("edits text in place and saves it", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_cabin_notes_txt");
    await expect.element(page.getByText("Bring firewood.")).toBeVisible();
    await page.getByRole("button", { name: "Edit" }).click();
    const editor = page.getByRole("textbox", { name: "Edit Cabin notes" });
    await userEvent.fill(editor, "Bring firewood and matches.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(page.getByText("Bring firewood and matches.")).toBeVisible();
    expect(env.fake.callsTo("update")[0]!.input).toMatchObject({
      content: "Bring firewood and matches.",
    });
  });
});

describe("history", () => {
  it("previews an older commit and restores it without losing the newer one", async () => {
    using env = await setup();
    const first = env.fake.summary("art_groceries_md").revision;
    env.fake.editElsewhere("art_groceries_md", "- [x] Milk\n- [ ] Eggs\n- [ ] Bread\n");
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_groceries_md");
    await expect.element(task("Bread")).toBeVisible();

    await page.getByRole("button", { name: "History" }).click();
    const older = page.getByRole("button", { name: /Create groceries\.md/ });
    await expect
      .element(page.getByRole("button", { name: /Edited elsewhere · Current/ }))
      .toBeVisible();
    await older.click();
    await expect.element(page.getByText(/Viewing/)).toBeVisible();
    expect(task("Bread").elements()).toHaveLength(0);
    expect(
      env.fake
        .callsTo("get")
        .some((call) => (call.input as { revision?: string }).revision === first),
    ).toBe(true);

    await page.getByRole("button", { name: "Restore this version" }).click();
    await expect.poll(() => env.fake.callsTo("restore")).toHaveLength(1);
    expect(env.fake.callsTo("restore")[0]!.input).toMatchObject({
      key: "art_groceries_md",
      revision: first,
    });
    await expect.element(page.getByText(/Viewing/)).not.toBeInTheDocument();
    await expect.element(task("Eggs")).toBeVisible();
    expect(task("Bread").elements()).toHaveLength(0);
  });

  it("previews and restores the last saved version over edits on disk", async () => {
    using env = await setup();
    const saved = env.fake.summary("art_groceries_md").revision;
    env.fake.editOnDisk("art_groceries_md", "- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n", "dirty:b7ead");
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_groceries_md");
    await expect.element(task("Bread")).toBeVisible();

    await page.getByRole("button", { name: "History" }).click();
    await expect
      .element(page.getByRole("button", { name: /Edited on disk · Current/ }))
      .toBeVisible();
    const lastSaved = page.getByRole("button", { name: /Create groceries\.md/ });
    await expect.element(lastSaved).not.toHaveTextContent("Current");
    await lastSaved.click();
    await expect.element(page.getByText(/Viewing/)).toBeVisible();
    expect(task("Bread").elements()).toHaveLength(0);

    await page.getByRole("button", { name: "Restore this version" }).click();
    await expect.poll(() => env.fake.callsTo("restore")).toHaveLength(1);
    expect(env.fake.callsTo("restore")[0]!.input).toMatchObject({
      key: "art_groceries_md",
      revision: saved,
    });
    await expect.element(page.getByText(/Viewing/)).not.toBeInTheDocument();
    await expect.element(task("Eggs")).toBeVisible();
    expect(task("Bread").elements()).toHaveLength(0);
  });
});

describe("tables", () => {
  const wide = Array.from({ length: 31 }, (_, column) => `c${column}`).join(",");
  const TABLES: readonly FakeArtifactSeed[] = [
    {
      path: "data/prices.tsv",
      title: "Prices",
      content: "name\tprice\nPear\t3\nApple\t2\n",
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    {
      path: "data/wide.csv",
      title: "Wide table",
      content: `${wide}\n${wide}\n`,
      updatedAt: "2026-12-19T00:00:00.000Z",
    },
  ];

  it("splits a TSV into sortable columns and offers it raw as TSV", async () => {
    using env = await setup(TABLES);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_data_prices_tsv");
    await expect.element(heading("Prices")).toBeVisible();
    await expect.element(page.getByRole("columnheader", { name: "name" })).toBeVisible();
    await page.getByRole("button", { name: "price" }).click();
    const firstCells = () =>
      Array.from(document.querySelectorAll("tbody tr td:first-child"), (cell) => cell.textContent);
    await expect.poll(firstCells).toEqual(["Apple", "Pear"]);
    await expect.element(page.getByRole("button", { name: "Raw TSV" })).toBeVisible();
    expect(page.getByText(/Showing a preview/).elements()).toHaveLength(0);
  });

  it("says when a large table shows only a preview", async () => {
    using env = await setup(TABLES);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_data_wide_csv");
    await expect.element(heading("Wide table")).toBeVisible();
    await expect
      .element(page.getByText("Showing a preview of a large table. Download to see all of it."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Raw CSV" })).toBeVisible();
  });
});

describe("adding and changing artifacts", () => {
  it("writes a new Markdown note in the selected folder", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary("art_travel_florida_drive_md");
    await expect.element(heading("The drive to Florida")).toBeVisible();
    await page.getByRole("button", { name: "New or upload" }).click();
    await userEvent.fill(page.getByLabelText("File name"), "packing");
    await userEvent.fill(page.getByLabelText("Title (optional)"), "Packing list");
    await userEvent.fill(page.getByLabelText("Short description (optional)"), "What to bring");
    await userEvent.fill(page.getByLabelText("Content"), "- [ ] Sunscreen");
    await page.getByRole("button", { name: "Create" }).click();
    await expect.element(heading("Packing list")).toBeVisible();
    expect(env.fake.callsTo("create")[0]!.input).toMatchObject({
      path: "travel/florida/packing.md",
      title: "Packing list",
      description: "What to bring",
      content: "- [ ] Sunscreen",
    });
    await expect.element(page.getByText("9 artifacts")).toBeVisible();
  });

  it("uploads files and a zipped site", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await expect.element(heading("Grocery list")).toBeVisible();
    await page.getByRole("button", { name: "New or upload" }).click();
    await page.getByRole("button", { name: "Upload files" }).click();
    await userEvent.fill(page.getByLabelText("Folder"), "receipts");
    await page
      .getByLabelText("Files")
      .upload([new File(["%PDF"], "hotel.pdf", { type: "application/pdf" })]);
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    await expect.element(heading("hotel.pdf")).toBeVisible();
    expect(env.fake.callsTo("upload")[0]!.input).toMatchObject({ path: "receipts/hotel.pdf" });

    await page.getByRole("button", { name: "New or upload" }).click();
    await page.getByRole("button", { name: "Upload site (.zip)" }).click();
    await userEvent.fill(page.getByLabelText("Folder"), "sites");
    await page
      .getByLabelText("Site .zip")
      .upload([new File(["PK"], "menu.zip", { type: "application/zip" })]);
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    await expect.element(heading("menu")).toBeVisible();
    expect(env.fake.callsTo("upload")[1]!.input).toMatchObject({
      path: "sites/menu",
      extractZip: true,
    });
  });

  it("renames, moves, and describes an artifact", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_travel_cabin_notes_txt");
    await expect.element(heading("Cabin notes")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "Rename, move, or details" }).click();
    await userEvent.fill(page.getByLabelText("Path"), "travel/archive/cabin.txt");
    await userEvent.fill(page.getByLabelText("Title"), "Old cabin notes");
    await userEvent.fill(page.getByLabelText("Short description (optional)"), "From last summer");
    await page.getByRole("button", { name: "Save" }).click();
    await expect.element(heading("Old cabin notes")).toBeVisible();
    await expect.element(page.getByText("From last summer")).toBeVisible();
    expect(env.fake.callsTo("move")[0]!.input).toMatchObject({
      key: "art_travel_cabin_notes_txt",
      toPath: "travel/archive/cabin.txt",
    });
    expect(env.fake.callsTo("update")[0]!.input).toMatchObject({
      title: "Old cabin notes",
      description: "From last summer",
    });
  });

  it("deletes from the project after a plain confirmation", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary("art_travel_cabin_notes_txt");
    await expect.element(heading("Cabin notes")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "Delete from project…" }).click();
    const confirm = page.getByRole("dialog", { name: /Delete “Cabin notes”/ });
    await expect.element(confirm).toBeVisible();
    expect(confirm.element().textContent).not.toMatch(/Detach/);
    await page.getByRole("button", { name: "Delete from project" }).click();
    await expect.element(confirm).not.toBeInTheDocument();
    await expect.element(page.getByText("7 artifacts")).toBeVisible();
    expect(env.fake.callsTo("delete")[0]!.input).toMatchObject({
      key: "art_travel_cabin_notes_txt",
    });
    expect(rows()).not.toContain("Cabin notes");
  });

  it("backs up to GitHub only when asked, and syncs or disconnects", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary();
    await expect.element(heading("Grocery list")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "GitHub backup" }).click();
    await expect.element(page.getByText("Not backed up. Everything stays local.")).toBeVisible();
    await userEvent.fill(page.getByLabelText("GitHub owner or org"), "moore-family");
    await page.getByRole("button", { name: "Save as default" }).click();
    await expect.poll(() => env.fake.callsTo("setDefaultGithubOrg")).toHaveLength(1);
    await userEvent.fill(
      page.getByLabelText("New private repo name (optional)"),
      "family-artifacts",
    );
    await page.getByRole("button", { name: "Create private repo and back up" }).click();
    await expect.element(page.getByText("moore-family/family-artifacts")).toBeVisible();
    expect(env.fake.callsTo("createRemote")[0]!.input).toMatchObject({
      org: "moore-family",
      repoName: "family-artifacts",
    });
    await page.getByRole("button", { name: "Push" }).click();
    await expect.poll(() => env.fake.callsTo("syncRemote")).toHaveLength(1);
    expect(env.fake.callsTo("syncRemote")[0]!.input).toMatchObject({ direction: "push" });
    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect.element(page.getByText("Not backed up. Everything stays local.")).toBeVisible();
  });
});

describe("archiving", () => {
  const GROCERIES = "art_groceries_md";

  async function archiveGroceries() {
    await expect.element(heading("Grocery list")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
    await expect.element(heading("Grocery list")).not.toBeInTheDocument();
  }

  it("archives from the menu, leaves the active library, and undoes from the toast", async () => {
    using env = await setup();
    await using _screen = await render(
      env.wrap(
        <ToastProvider>
          <ChatWithLibrary />
        </ToastProvider>,
      ),
    );
    const row = page.getByTestId("thread-details-artifacts-row");
    await expect.element(row).toHaveTextContent("Artifacts8");
    browseLibrary(GROCERIES);
    await expect.element(page.getByText("8 artifacts")).toBeVisible();
    expect(archivedRow().elements()).toHaveLength(0);
    await moreActions().click();
    await expect.element(page.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    const items = page
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent);
    expect(items.indexOf("Archive")).toBe(items.indexOf("Delete from project…") - 1);
    await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
    await expect.poll(() => env.fake.callsTo("archive")).toHaveLength(1);
    expect(env.fake.callsTo("archive")[0]!.input).toMatchObject({
      key: GROCERIES,
      actor: { kind: "user", threadId: PATRICK },
    });

    await expect.element(page.getByText("Archived Grocery list")).toBeVisible();
    await expect.element(page.getByText("Kept in Archived. Links still open it.")).toBeVisible();
    await expect.element(page.getByText("7 artifacts")).toBeVisible();
    await expect.element(heading("Trip Companion")).toBeVisible();
    expect(rows()).not.toContain("Grocery list");
    await page.getByRole("button", { name: "Recent" }).click();
    expect(rows()).not.toContain("Grocery list");
    await expect.element(row).toHaveTextContent("Artifacts7");
    await expect.element(archivedRow()).toHaveTextContent("Archived1");

    await page.getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => env.fake.callsTo("unarchive")).toHaveLength(1);
    expect(env.fake.callsTo("unarchive")[0]!.input).not.toHaveProperty("toPath");
    await expect.element(heading("Grocery list")).toBeVisible();
    await expect.element(page.getByText("8 artifacts")).toBeVisible();
    expect(rows()).toContain("Grocery list");
    await expect.element(archivedRow()).not.toBeInTheDocument();
    await expect.element(row).toHaveTextContent("Artifacts8");
  });

  it("keeps it out of the library after reopening and reads it from Archived, read only", async () => {
    using env = await setup();
    env.fake.editElsewhere(GROCERIES, "- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n");
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary(GROCERIES);
    await archiveGroceries();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();

    openLibrary();
    await expect.element(page.getByText("7 artifacts")).toBeVisible();
    expect(rows()).not.toContain("Grocery list");
    await archivedRow().click();
    await expect.element(page.getByText("1 archived")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Active library" })).toBeVisible();
    await expect.element(page.getByLabelText("Find an archived artifact")).toBeVisible();
    expect(page.getByRole("button", { name: "New or upload" }).elements()).toHaveLength(0);
    expect(rows()).toEqual(["Grocery list"]);
    expect(
      library()
        .getByRole("button", { name: /^Grocery list/ })
        .element().textContent,
    ).toBe("Grocery listgroceries.md · just now");

    await expect.element(heading("Grocery list")).toBeVisible();
    await expect.element(page.getByText("Archived artifact · Family")).toBeVisible();
    await expect.element(page.getByText("Archived just now · Read only")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
    await expect.element(task("Bread")).toBeDisabled();
    expect(page.getByRole("button", { name: "Edit" }).elements()).toHaveLength(0);
    await task("Bread").click({ force: true });
    await expect.element(task("Bread")).not.toBeChecked();
    expect(env.fake.callsTo("update")).toHaveLength(0);

    await moreActions().click();
    await expect.element(page.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    const items = page
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent);
    expect(items).toEqual([
      "Restore to library",
      "Download",
      "Open direct link",
      "Copy link",
      "GitHub backup",
      "Delete permanently…",
    ]);
    await userEvent.keyboard("{Escape}");

    await page.getByRole("button", { name: "History" }).click();
    await expect
      .element(page.getByRole("button", { name: /Archive groceries\.md · Current/ }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: /Edited elsewhere/ })).toBeVisible();
    await page.getByRole("button", { name: /Create groceries\.md/ }).click();
    await expect.element(page.getByText(/Viewing/)).toBeVisible();
    expect(task("Bread").elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Restore this version" }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Back to archived version" }).click();
    await expect.element(task("Bread")).toBeVisible();
    expect(env.fake.callsTo("restore")).toHaveLength(0);
  });

  it("restores from Archived into the active library, editable again", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary(GROCERIES);
    await archiveGroceries();
    await archivedRow().click();
    await expect.element(page.getByText("Archived just now · Read only")).toBeVisible();

    await page.getByRole("button", { name: "Restore", exact: true }).click();
    await expect.poll(() => env.fake.callsTo("unarchive")).toHaveLength(1);
    expect(env.fake.callsTo("unarchive")[0]!.input).toMatchObject({ key: GROCERIES });
    await expect.element(page.getByText("8 artifacts")).toBeVisible();
    await expect.element(page.getByText("Artifact · Family", { exact: true })).toBeVisible();
    expect(page.getByText(/Read only/).elements()).toHaveLength(0);
    await expect.element(task("Milk")).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Edit" })).toBeVisible();
    expect(rows()).toContain("Grocery list");
    await expect.element(archivedRow()).not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    openLibrary();
    await expect.element(page.getByText("8 artifacts")).toBeVisible();
    expect(rows()).toContain("Grocery list");
    expect(archivedRow().elements()).toHaveLength(0);
  });

  it("asks for a new path when another artifact took its place, and keeps both", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary(GROCERIES);
    await archiveGroceries();
    await page.getByRole("button", { name: "New or upload" }).click();
    await userEvent.fill(page.getByLabelText("Folder"), "");
    await userEvent.fill(page.getByLabelText("File name"), "groceries");
    await userEvent.fill(page.getByLabelText("Content"), "- [ ] Bread");
    await page.getByRole("button", { name: "Create" }).click();
    await expect.element(heading("groceries.md")).toBeVisible();
    expect(env.fake.callsTo("create")[0]!.input).toMatchObject({ path: "groceries.md" });

    await archivedRow().click();
    await expect.element(heading("Grocery list")).toBeVisible();
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    const conflict = page.getByRole("dialog", { name: "Restore “Grocery list”" });
    await expect.element(conflict).toBeVisible();
    await expect
      .element(
        conflict.getByText(
          "groceries.md is now used by another artifact. Choose a new path to restore it.",
        ),
      )
      .toBeVisible();
    await expect
      .element(conflict.getByLabelText("Restore to"))
      .toHaveValue("groceries-restored.md");
    await conflict.getByRole("button", { name: "Restore" }).click();
    await expect.element(conflict).not.toBeInTheDocument();
    expect(env.fake.callsTo("unarchive").map((call) => call.input)).toMatchObject([
      { key: GROCERIES },
      { key: GROCERIES, toPath: "groceries-restored.md" },
    ]);
    await expect.element(heading("Grocery list")).toBeVisible();
    await expect.element(page.getByText("groceries-restored.md", { exact: true })).toBeVisible();
    await expect.element(page.getByText("9 artifacts")).toBeVisible();
    expect(rows()).toEqual(expect.arrayContaining(["Grocery list", "groceries.md"]));
    expect(env.fake.summary("groceries.md").key).not.toBe(GROCERIES);
  });

  it("deletes an archived artifact for good only from its own confirmation", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary(GROCERIES);
    await archiveGroceries();
    await archivedRow().click();
    await expect.element(heading("Grocery list")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "Delete permanently…" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete “Grocery list” permanently?" });
    await expect.element(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Delete permanently" }).click();
    await expect.element(confirm).not.toBeInTheDocument();
    expect(env.fake.callsTo("delete")[0]!.input).toMatchObject({ key: GROCERIES });
    await expect.element(page.getByText("No archived artifacts.")).toBeVisible();
    await expect.element(page.getByText("0 archived")).toBeVisible();
    expect(rows()).not.toContain("Grocery list");
    await expect.element(page.getByText("Nothing archived")).toBeVisible();
    expect(page.getByRole("heading", { level: 1 }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Edit" }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Back to active library" }).click();
    await expect.element(page.getByText("7 artifacts")).toBeVisible();
    await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(page.getByText(/Read only/).elements()).toHaveLength(0);
    expect(rows()).not.toContain("Grocery list");
    expect(archivedRow().elements()).toHaveLength(0);
  });

  it("stays in Archived after deleting the last archived artifact opened from a link", async () => {
    using env = await setup();
    await env.fake.client.archive({
      projectId: TEST_PROJECT_ID,
      key: GROCERIES,
      actor: { kind: "user", label: "User" },
    });
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary(GROCERIES);
    await expect.element(heading("Grocery list")).toBeVisible();
    await showLibrary().click();
    await expect.element(page.getByText("1 archived")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "Delete permanently…" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete “Grocery list” permanently?" });
    await confirm.getByRole("button", { name: "Delete permanently" }).click();
    await expect.element(confirm).not.toBeInTheDocument();
    await expect.element(page.getByText("Nothing archived")).toBeVisible();
    expect(page.getByRole("heading", { level: 1 }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Back to active library" }).click();
    await expect.element(page.getByText("7 artifacts")).toBeVisible();
    await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
  });

  it("offers a path beside a site that took an archived artifact's folder", async () => {
    using env = await setup([
      { path: "converted-folder/plan.md", title: "Plan", content: "- [ ] Draft" },
      { path: "converted-folder", title: "Converted", siteFiles: { "index.html": "<p>site</p>" } },
    ]);
    const plan = env.fake.summary("converted-folder/plan.md").key;
    await env.fake.client.archive({
      projectId: TEST_PROJECT_ID,
      key: plan,
      actor: { kind: "user", label: "User" },
    });
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary(plan);
    await expect.element(heading("Plan")).toBeVisible();
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    const conflict = page.getByRole("dialog", { name: "Restore “Plan”" });
    await expect
      .element(
        conflict.getByText(
          "converted-folder/plan.md cannot be restored at its old path. Choose a new path to restore it.",
        ),
      )
      .toBeVisible();
    await expect.element(conflict.getByLabelText("Restore to")).toHaveValue("plan-restored.md");
    await conflict.getByRole("button", { name: "Restore" }).click();
    await expect.element(conflict).not.toBeInTheDocument();
    expect(env.fake.callsTo("unarchive").map((call) => call.input)).toMatchObject([
      { key: plan },
      { key: plan, toPath: "plan-restored.md" },
    ]);
    await expect.element(page.getByText("plan-restored.md", { exact: true })).toBeVisible();
  });

  it("never shows an archived artifact in an empty active library", async () => {
    using env = await setup(LIBRARY.filter((seed) => seed.path === "groceries.md"));
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    browseLibrary(GROCERIES);
    await expect.element(heading("Grocery list")).toBeVisible();
    await moreActions().click();
    await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
    await expect.poll(() => env.fake.callsTo("archive")).toHaveLength(1);
    await expect.element(page.getByText("Archived just now · Read only")).toBeVisible();

    await page.getByRole("button", { name: "Active library" }).click();
    await expect.element(page.getByText("Nothing here yet")).toBeVisible();
    expect(heading("Grocery list").elements()).toHaveLength(0);
    expect(page.getByText(/Read only/).elements()).toHaveLength(0);
  });
});

describe("layout", () => {
  it.each([360, 720])("keeps Close on screen at %ipx with a long thread title", async (width) => {
    using env = await setup(LIBRARY, width, 800);
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary(
      "art_groceries_md",
      "A very long thread title about planning the whole family's Florida road trip",
    );
    const close = page.getByRole("button", { name: /^Back to A very long thread title/ });
    await expect.element(close).toBeVisible();
    const box = close.element().getBoundingClientRect();
    const frame = dialog().element().getBoundingClientRect();
    expect(box.right).toBeLessThanOrEqual(frame.right + 0.5);
    expect(box.left).toBeGreaterThanOrEqual(frame.left);
    expect(box.width).toBeGreaterThan(16);
  });

  it("follows T3's light and dark themes", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    openLibrary("art_groceries_md");
    const stage = page.getByRole("main", { name: "Grocery list" });
    await expect.element(stage).toBeVisible();
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.remove("dark");
      const light = getComputedStyle(stage.element()).backgroundColor;
      root.classList.add("dark");
      await expect.poll(() => getComputedStyle(stage.element()).backgroundColor).not.toBe(light);
    } finally {
      root.classList.toggle("dark", wasDark);
    }
  });
});

describe("artifact_show", () => {
  const event = {
    type: "present" as const,
    projectId: TEST_PROJECT_ID,
    threadId: PATRICK,
    artifactKey: "art_travel_florida_drive_md",
    path: "travel/florida/drive.md",
    title: "Drive itinerary",
    kind: "markdown" as const,
    presentedBy: { kind: "agent" as const, label: "Patrick" },
    requestedAt: "2026-12-24T12:00:00.000Z",
  };

  it("opens the artifact over the thread on screen with who showed it", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK });
    expect(presentArtifact(TEST_ENVIRONMENT_ID, event)).toBe(true);
    await expect.element(heading("The drive to Florida")).toBeVisible();
    await expect.element(page.getByText("Shown by Patrick")).toBeVisible();
    expect(library().elements()).toHaveLength(0);
    await expect.element(showLibrary()).toHaveAttribute("aria-pressed", "false");
    await showLibrary().click();
    await expect.element(library()).toBeVisible();
    await page.getByRole("button", { name: "Grocery list" }).click();
    await expect.element(heading("Grocery list")).toBeVisible();
    expect(page.getByText("Shown by Patrick").elements()).toHaveLength(0);
  });

  it("does nothing while the page is hidden, and nothing later", async () => {
    using env = await setup();
    await using _screen = await render(env.wrap(<ArtifactsWorkspaceModal />));
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    try {
      expect(presentArtifact(TEST_ENVIRONMENT_ID, event)).toBe(false);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
    expect(document.visibilityState).toBe("visible");
    expect(useArtifactsStore.getState().open).toBe(false);
    expect(dialog().elements()).toHaveLength(0);
  });
});
