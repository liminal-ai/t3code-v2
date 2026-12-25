import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import { describe, expect, it } from "vite-plus/test";

import { createFakeArtifactsClient } from "./artifacts.testkit";
import {
  ancestorPaths,
  buildFolderTree,
  byRecent,
  csvTable,
  delimiterOf,
  downloadFileName,
  isEditedOnDisk,
  matchesQuery,
  treeOrder,
  viewerLinkKey,
  type ArtifactTreeNode,
} from "./model";

const PROJECT = ProjectId.make("project-model");

async function library(): Promise<readonly ArtifactSummary[]> {
  const { client } = createFakeArtifactsClient(
    [
      {
        path: "travel/florida/drive.md",
        title: "Drive itinerary",
        updatedAt: "2026-12-22T00:00:00Z",
      },
      {
        path: "travel/florida/companion",
        title: "Trip Companion",
        description: "Live map and packing list",
        siteFiles: { "index.html": "<p>x</p>", "css/site.css": "p{}" },
        updatedAt: "2026-12-23T00:00:00Z",
      },
      { path: "travel/cabin/budget.csv", title: "Cabin budget", updatedAt: "2026-12-10T00:00:00Z" },
      { path: "groceries.md", title: "Groceries", updatedAt: "2026-12-24T00:00:00Z" },
    ],
    PROJECT,
  );
  return (await client.list(PROJECT)).items;
}

function outline(nodes: readonly ArtifactTreeNode[]): unknown[] {
  return nodes.map((node) =>
    node.type === "artifact"
      ? node.artifact.title
      : { [`${node.name} (${node.count})`]: outline(node.children) },
  );
}

describe("buildFolderTree", () => {
  it("nests folders before artifacts and keeps a site as one artifact", async () => {
    const tree = buildFolderTree(await library());
    expect(outline(tree)).toEqual([
      {
        "travel (3)": [
          { "cabin (1)": ["Cabin budget"] },
          { "florida (2)": ["Drive itinerary", "Trip Companion"] },
        ],
      },
      "Groceries",
    ]);
    expect(treeOrder(tree).map((artifact) => artifact.title)).not.toContain("index.html");
  });

  it("names every folder that holds an artifact, outermost first", () => {
    expect(ancestorPaths("travel/florida")).toEqual(["travel", "travel/florida"]);
    expect(ancestorPaths("")).toEqual([]);
  });
});

describe("search and order", () => {
  it("matches every word against the title, path, and description", async () => {
    const items = await library();
    const titles = (query: string) =>
      items.filter((artifact) => matchesQuery(artifact, query)).map((artifact) => artifact.title);
    expect(titles("packing")).toEqual(["Trip Companion"]);
    expect(titles("florida drive")).toEqual(["Drive itinerary"]);
    expect(titles("CABIN")).toEqual(["Cabin budget"]);
    expect(titles("")).toHaveLength(4);
  });

  it("lists the most recently updated first", async () => {
    expect(byRecent(await library()).map((artifact) => artifact.title)).toEqual([
      "Groceries",
      "Trip Companion",
      "Drive itinerary",
      "Cabin budget",
    ]);
  });
});

describe("artifact details", () => {
  it("reads a dirty revision as edited on disk", () => {
    expect(isEditedOnDisk("dirty:4f2a")).toBe(true);
    expect(isEditedOnDisk("4f2a9c1")).toBe(false);
  });

  it("downloads a site as a zip named for its folder", async () => {
    const site = (await library()).find((artifact) => artifact.kind === "site")!;
    expect(downloadFileName(site)).toBe("companion.zip");
  });

  it("keys a viewer link by its id, or by its path when it has none", () => {
    expect(viewerLinkKey("notes/a.md", "art_1")).toBe("art_1");
    expect(viewerLinkKey("notes/a.md", null)).toBe("path:notes/a.md");
  });

  it("reads numeric CSV columns", () => {
    const table = csvTable('Item,Cost,Nights\nHotel,"$1,200.50",2\nGas,85,1\n');
    expect(table.header).toEqual(["Item", "Cost", "Nights"]);
    expect(table.numeric).toEqual([false, true, true]);
    expect(table.truncated).toBe(false);
  });

  it("splits a TSV on tabs", () => {
    const table = csvTable("name\tprice\nApple\t2\n", "\t");
    expect(table.header).toEqual(["name", "price"]);
    expect(table.rows).toEqual([["Apple", "2"]]);
    expect(table.numeric).toEqual([false, true]);
  });

  it("picks tabs for a TSV artifact and commas for a CSV one", () => {
    expect(delimiterOf({ path: "data/prices.tsv", mimeType: "text/tab-separated-values" })).toBe(
      "\t",
    );
    expect(delimiterOf({ path: "data/prices.TSV", mimeType: "text/plain" })).toBe("\t");
    expect(delimiterOf({ path: "data/prices.csv", mimeType: "text/csv" })).toBe(",");
  });

  it("says when a table is only a preview", () => {
    const wide = Array.from({ length: 31 }, (_, column) => `c${column}`).join(",");
    expect(csvTable(`${wide}\n${wide}\n`).truncated).toBe(true);
    expect(csvTable(`Note\n${"x".repeat(2001)}\n`).truncated).toBe(true);
  });
});
