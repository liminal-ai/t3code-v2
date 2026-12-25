import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ArtifactsWorkspaceModal } from "./ArtifactsWorkspaceModal";
import { closeArtifacts, openArtifacts, useArtifactsStore } from "./artifactsStore";
import { ArtifactsFootRow } from "./ThreadArtifactsRow";

const family = { key: "env:family", name: "Family" };
const patrick = { key: "env:t-patrick", title: "Patrick" };
const savannah = { key: "env:t-savannah", title: "Savannah hotels" };
const groceries = { key: "env:t-groceries", title: "Grocery run" };

const openFromPatrick = () =>
  openArtifacts({ project: family, thread: patrick, projectThreads: [savannah] });
const openProject = () =>
  openArtifacts({ project: family, thread: null, projectThreads: [], tab: "project" });

function ChatWithLibrary() {
  return (
    <>
      <div data-testid="conversation" style={{ height: 300, overflow: "auto" }}>
        <div style={{ height: 3000 }}>Conversation</div>
      </div>
      <textarea aria-label="Draft" />
      <ArtifactsFootRow project={family} thread={patrick} onOpen={openFromPatrick} />
      <ArtifactsFootRow project={family} thread={groceries} onOpen={() => {}} />
      <ArtifactsWorkspaceModal />
    </>
  );
}

const dialog = () => page.getByRole("dialog", { name: "Artifacts" });
const heading = (name: string) => page.getByRole("heading", { level: 1, name });
const rows = () =>
  Array.from(document.querySelectorAll("[data-artifact-row]"), (row) =>
    row.getAttribute("data-artifact-row"),
  );
const position = () => page.getByLabelText("Position in list");

async function freshLibrary(height = 900): Promise<Disposable> {
  await page.viewport(1400, height);
  const empty = () =>
    useArtifactsStore.setState({
      libraries: {},
      attachments: {},
      threads: {},
      selection: {},
      open: false,
      target: null,
    });
  empty();
  return { [Symbol.dispose]: empty };
}

describe("opening from the thread details row", () => {
  it("opens over the thread and closes back to the same scroll, draft and focus", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ChatWithLibrary />);
    const conversation = page.getByTestId("conversation").element();
    conversation.scrollTop = 1200;
    await userEvent.fill(page.getByLabelText("Draft"), "Half-written reply");
    const patrickRow = page.getByTestId("thread-details-artifacts-row").nth(0);
    await expect.element(patrickRow).toHaveTextContent("Artifacts3 attached");
    await expect
      .element(page.getByTestId("thread-details-artifacts-row").nth(1))
      .toHaveTextContent("ArtifactsLibrary");

    await patrickRow.click();
    await expect.element(dialog()).toBeVisible();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Thread · 3" }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(page.getByTestId("conversation").element()).toBe(conversation);
    expect(conversation.scrollTop).toBe(1200);
    await expect.element(page.getByLabelText("Draft")).toHaveValue("Half-written reply");
    await expect.element(patrickRow).toHaveFocus();
  });
});

describe("navigating the library", () => {
  it("switches between the thread's attachments and the project's folders or recent list", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ChatWithLibrary />);
    openFromPatrick();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    expect(rows()).toEqual(["Drive itinerary", "Trip Companion", "Packing checklist"]);

    await page.getByRole("button", { name: "Project · 30" }).click();
    await expect
      .element(page.getByRole("button", { name: /^Summer cabin/ }))
      .toHaveAttribute("aria-expanded", "false");
    expect(rows()).toHaveLength(8);
    expect(rows()).toContain("Florida waypoints.gpx");

    await page.getByRole("button", { name: /^Household/ }).click();
    await expect.element(page.getByRole("button", { name: /^Renovation/ })).toBeVisible();

    await page.getByRole("button", { name: "Recent" }).click();
    await expect.poll(rows).toHaveLength(30);
    expect(rows()[0]).toBe("Drive itinerary");
  });

  it("filters all 30 artifacts and opens the folders that hold matches", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    const search = page.getByRole("textbox", { name: "Find an artifact" });
    await userEvent.fill(search, "pdf");
    await expect.element(page.getByText("5 of 30 match")).toBeVisible();
    expect(rows()).toEqual([
      "Hotel confirmation - Perry Lane.pdf",
      "Driving directions.pdf",
      "Contractor estimate.pdf",
      "Property tax statement.pdf",
      "Allergy action card.pdf",
    ]);

    await userEvent.fill(search, "summer cabin csv");
    await expect.poll(rows).toEqual(["Boat rental quotes.csv"]);

    await userEvent.fill(search, "nothing like this");
    await expect.element(page.getByText("Nothing matches.")).toBeVisible();

    await page.getByRole("button", { name: "Clear search" }).click();
    await expect.poll(rows).toHaveLength(8);
  });

  it("replaces the document on a single click and starts it at the top", async () => {
    using _library = await freshLibrary(560);
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    const stage = page.getByRole("main").element();
    stage.scrollTop = 300;
    expect(stage.scrollTop).toBeGreaterThan(0);

    await page.getByRole("button", { name: "Hotels" }).click();
    await expect.element(heading("Overnight in Savannah")).toBeVisible();
    expect(page.getByRole("main").element().scrollTop).toBe(0);
    await expect.element(position()).toHaveTextContent("4 / 30");
  });

  it("steps with previous, next and the arrow keys, opening folders on the way", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await expect.element(heading("The drive to Florida")).toBeVisible();

    await page.getByRole("button", { name: "Next artifact" }).click();
    await expect.element(heading("Trip Companion")).toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(heading("Packing checklist")).toBeVisible();
    await expect.element(position()).toHaveTextContent("3 / 30");
    await userEvent.keyboard("{ArrowLeft}");
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(heading("The drive to Florida")).toBeVisible();

    await page.getByRole("button", { name: "Previous artifact" }).click();
    await expect.element(heading("Weeknight meal rotation")).toBeVisible();
    await expect.element(position()).toHaveTextContent("30 / 30");
    expect(rows()).toContain("Weeknight meal rotation");

    await page.getByRole("textbox", { name: "Find an artifact" }).click();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(heading("Weeknight meal rotation")).toBeVisible();
  });

  it("widens to full width and back", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await expect.element(dialog()).toBeVisible();
    const width = () => (dialog().element() as HTMLElement).offsetWidth;
    expect(width()).toBe(1240);

    await page.getByRole("button", { name: "Full width" }).click();
    await expect.poll(width).toBe(1400 - 32);
    await page.getByRole("button", { name: "Exit full width" }).click();
    await expect.poll(width).toBe(1240);
  });
});

describe("artifact kinds", () => {
  it("keeps a compound site as one artifact, running in a sandbox, with its files inspector", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    expect(rows()).toContain("Trip Companion");
    expect(rows()).not.toContain("index.html");

    await page.getByRole("button", { name: "Trip Companion" }).click();
    const frame = page.getByTitle("Trip Companion");
    await expect.element(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
    // The frame has an opaque origin, so only Playwright's own click can reach into it; it
    // finds the stop tabs the site's script renders from stops.json.
    await page
      .frameLocator(frame)
      .getByRole("tab", { name: /Savannah, Georgia/ })
      .click();

    await page.getByRole("button", { name: "Site files (5)" }).click();
    const files = page.getByRole("complementary", { name: "Site files" });
    expect(
      files
        .getByRole("tab")
        .elements()
        .map((tab) => tab.querySelector(".font-mono")?.textContent),
    ).toEqual(["index.html", "app.js", "styles.css", "stops.json", "coast.svg"]);
    await files.getByRole("tab", { name: /^app\.js/ }).click();
    await expect.element(files.getByText(/fetch\("stops\.json"\)/)).toBeVisible();
  });

  it("sizes a site's frame to its whole page, so the document scrolls instead", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await page.getByRole("button", { name: "Trip Companion" }).click();
    const frame = page.getByTitle("Trip Companion").element() as HTMLIFrameElement;
    await expect.poll(() => frame.getBoundingClientRect().height).toBeGreaterThan(800);
    const stage = page.getByRole("main").element();
    expect(stage.scrollHeight).toBeGreaterThan(stage.clientHeight);
  });

  it("checks off a task and keeps it checked after moving away", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await page.getByRole("button", { name: "Packing checklist" }).click();
    const sunglasses = page.getByRole("checkbox", { name: "Toggle task" }).nth(1);
    await expect.element(sunglasses).not.toBeChecked();
    await sunglasses.click();
    await expect.element(sunglasses).toBeChecked();

    await page.getByRole("button", { name: "Hotels" }).click();
    await page.getByRole("button", { name: "Packing checklist" }).click();
    await expect.element(page.getByRole("checkbox", { name: "Toggle task" }).nth(1)).toBeChecked();
  });

  it("previews an older version and restores it as the newest", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    openProject();
    await page.getByRole("button", { name: "History, 3 versions" }).click();
    await page.getByRole("button", { name: /^Version 1/ }).click();
    await expect.element(page.getByText(/^Viewing version 1 from/)).toBeVisible();
    await expect.element(page.getByText(/Drive straight through on I-95/)).toBeVisible();

    await page.getByRole("button", { name: "Restore this version" }).click();
    await expect.element(page.getByRole("button", { name: "History, 4 versions" })).toBeVisible();
    await expect.element(page.getByText(/Drive straight through on I-95/)).toBeVisible();
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();
  });
});

describe("narrow screens", () => {
  it("keeps the close button on screen and working at phone width", async () => {
    using _library = await freshLibrary();
    await page.viewport(390, 844);
    await using _screen = await render(<ChatWithLibrary />);
    openArtifacts({ project: family, thread: patrick, projectThreads: [], artifactId: "hotels" });
    await expect.element(heading("Overnight in Savannah")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Attach" })).toBeVisible();

    const close = page.getByRole("button", { name: "Back to Patrick" });
    const box = close.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(390);
    const bar = close.element().parentElement!;
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);

    await close.click();
    await expect.element(dialog()).not.toBeInTheDocument();
  });

  it("keeps the whole close button inside the dialog when a long thread title fills the bar", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ArtifactsWorkspaceModal />);
    const thread = { key: "env:t-long", title: "Florida trip planning with Patrick" };
    for (const width of [360, 640, 720]) {
      for (const artifactId of ["hotels", "packing-checklist"]) {
        await page.viewport(width, 800);
        openArtifacts({ project: family, thread, projectThreads: [], artifactId });
        const close = page.getByRole("button", { name: `Back to ${thread.title}` });
        await expect.element(close).toBeVisible();
        const box = close.element().getBoundingClientRect();
        const bounds = dialog().element().getBoundingClientRect();
        expect(box.right, `${width}px, ${artifactId}`).toBeLessThanOrEqual(bounds.right);
        closeArtifacts();
        await expect.element(dialog()).not.toBeInTheDocument();
      }
    }
  });
});

describe("detach and delete", () => {
  it("detaches from the thread only, and deletes from the project only when chosen", async () => {
    using _library = await freshLibrary();
    await using _screen = await render(<ChatWithLibrary />);
    openFromPatrick();
    await expect.element(heading("The drive to Florida")).toBeVisible();
    const patrickRow = page.getByTestId("thread-details-artifacts-row").nth(0);

    await page.getByRole("button", { name: "Detach", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Thread · 2" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Project · 30" })).toBeVisible();
    await expect.element(patrickRow).toHaveTextContent("Artifacts2 attached");
    await page.getByRole("button", { name: "Attach to Patrick" }).click();
    await expect.element(page.getByRole("button", { name: "Thread · 3" })).toBeVisible();

    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete from project…" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete “Drive itinerary”?" });
    await expect.element(confirm.getByText("Delete from Family")).toBeVisible();
    await confirm.getByRole("button", { name: /Detach from Patrick instead/ }).click();
    await expect.element(confirm).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Thread · 2" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Project · 30" })).toBeVisible();

    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete from project…" }).click();
    await expect.element(confirm.getByText("Detach from Patrick instead")).not.toBeInTheDocument();
    await confirm.getByRole("button", { name: /Delete from Family/ }).click();
    await expect.element(page.getByRole("button", { name: "Project · 29" })).toBeVisible();
    await expect.element(heading("The drive to Florida")).not.toBeInTheDocument();
  });
});
