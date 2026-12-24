import { describe, expect, it } from "vite-plus/test";

import {
  ancestorPaths,
  buildFolderTree,
  byRecent,
  csvTable,
  downloadFileName,
  matchesQuery,
  siteDocument,
  timeAgo,
  treeOrder,
  type Artifact,
  type ArtifactTreeNode,
} from "./model";
import { sampleLibrary } from "./sampleData";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const family = sampleLibrary("Family", NOW);
const byTitle = (title: string): Artifact => family.find((artifact) => artifact.title === title)!;

function outline(nodes: readonly ArtifactTreeNode[]): unknown[] {
  return nodes.map((node) =>
    node.type === "artifact"
      ? node.artifact.title
      : { [`${node.name} (${node.count})`]: outline(node.children) },
  );
}

describe("buildFolderTree", () => {
  it("nests folders first, in library order, with descendant counts", () => {
    const tree = buildFolderTree(family);
    expect(
      tree.map((node) => (node.type === "folder" ? `${node.name} ${node.count}` : "")),
    ).toEqual(["Travel 14", "Household 7", "Finance 5", "Health 2", "Kitchen 2"]);
    expect(outline(tree)[0]).toEqual({
      "Travel (14)": [
        {
          "Florida trip (8)": [
            "Drive itinerary",
            "Trip Companion",
            "Packing checklist",
            "Hotels",
            "Trip budget.csv",
            "Hotel confirmation - Perry Lane.pdf",
            "Savannah route map.svg",
            "Florida waypoints.gpx",
          ],
        },
        { "Summer cabin (4)": expect.any(Array) },
        { "Weekend ideas (2)": ["Weekend away", "Blue Ridge trails"] },
      ],
    });
  });

  it("keeps a compound site as one artifact, not a folder of its files", () => {
    const florida = buildFolderTree(family)[0]!;
    const paths = treeOrder([florida]).map((artifact) => artifact.title);
    expect(paths).toContain("Trip Companion");
    expect(paths).not.toContain("index.html");
    expect(byTitle("Trip Companion").versions[0].content).toMatchObject({
      kind: "site",
      root: "trip-companion",
      files: [
        { path: "index.html" },
        { path: "app.js" },
        { path: "styles.css" },
        { path: "stops.json" },
        { path: "coast.svg" },
      ],
    });
  });

  it("orders artifacts depth first, collapsed folders included, for previous and next", () => {
    const order = treeOrder(buildFolderTree(family));
    expect(order).toHaveLength(family.length);
    expect(order[0]?.title).toBe("Drive itinerary");
    expect(order.at(-1)?.title).toBe("Weeknight meal rotation");
  });

  it("names every folder that holds an artifact", () => {
    expect(ancestorPaths(byTitle("Hotels").folder)).toEqual(["Travel", "Travel / Florida trip"]);
  });
});

describe("matchesQuery", () => {
  it("matches every word against title, folder, type and summary", () => {
    const titles = (query: string) =>
      family.filter((artifact) => matchesQuery(artifact, query)).map((a) => a.title);
    expect(titles("savannah")).toEqual(["Drive itinerary", "Hotels", "Savannah route map.svg"]);
    expect(titles("pdf taxes")).toEqual(["Property tax statement.pdf"]);
    expect(titles("site")).toEqual(["Trip Companion", "Kitchen Layout Planner"]);
    expect(titles("summer cabin csv")).toEqual(["Boat rental quotes.csv"]);
    expect(titles("  ")).toHaveLength(family.length);
  });
});

describe("byRecent", () => {
  it("puts the most recently updated first", () => {
    expect(
      byRecent(family)
        .slice(0, 2)
        .map((artifact) => artifact.title),
    ).toEqual(["Drive itinerary", expect.stringMatching(/Trip Companion|Packing checklist/)]);
  });
});

describe("csvTable", () => {
  it("right-aligns numeric columns and totals them in their own format", () => {
    const table = csvTable('Item,Cost,Count\nHotel,$289,1\nFuel,"$1,096.50",2\n');
    expect(table.header).toEqual(["Item", "Cost", "Count"]);
    expect(table.numeric).toEqual([false, true, true]);
    expect(table.totals).toEqual([null, "$1,385.50", "3"]);
  });
});

describe("siteDocument", () => {
  it("inlines the folder so a sandboxed frame needs no network", () => {
    const html = siteDocument(
      [
        {
          path: "index.html",
          text: '<html><head><link rel="stylesheet" href="a.css"></head><body><img src="b.svg"><script src="c.js"></script></body></html>',
        },
        { path: "a.css", text: "body{color:red}" },
        { path: "b.svg", text: "<svg/>" },
        { path: "c.js", text: "fetch('d.json')" },
        { path: "d.json", text: '{"x":"</script>"}' },
      ],
      { scheme: "dark", tokens: { background: "#000" } },
    );
    expect(html).toContain("<style>body{color:red}</style>");
    expect(html).toContain("<script>fetch('d.json')</script>");
    expect(html).toContain('src="data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E"');
    expect(html).toContain(":root{color-scheme:dark;--background:#000;}");
    expect(html).toContain('"d.json":"{\\"x\\":\\"\\u003c/script>\\"}"');
    expect(html).not.toContain('href="a.css"');
  });
});

describe("downloadFileName", () => {
  it("adds the extension a kind needs only when the title lacks it", () => {
    expect(downloadFileName(byTitle("Drive itinerary"))).toBe("Drive itinerary.md");
    expect(downloadFileName(byTitle("Trip budget.csv"))).toBe("Trip budget.csv");
    expect(downloadFileName(byTitle("Trip Companion"))).toBe("Trip Companion.zip");
    expect(downloadFileName(byTitle("Florida waypoints.gpx"))).toBe("Florida waypoints.gpx");
  });
});

describe("timeAgo", () => {
  it("reads like a person would say it", () => {
    expect(timeAgo("2026-12-22T12:00:00.000Z", NOW)).toBe("2 days ago");
    expect(timeAgo("2026-12-17T12:00:00.000Z", NOW)).toBe("last week");
    expect(timeAgo("2026-12-24T11:59:30.000Z", NOW)).toBe("just now");
  });
});

describe("sample PDFs", () => {
  it("are valid PDF files with one page per entry", () => {
    const content = byTitle("Hotel confirmation - Perry Lane.pdf").versions[0].content;
    if (content.kind !== "pdf") throw new Error("expected a PDF");
    const text = atob(content.src.replace("data:application/pdf;base64,", ""));
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(text).toContain("/Count 3");
    const startxref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
  });
});
