import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import { describe, expect, it } from "vite-plus/test";

import {
  ancestorPaths,
  buildFolderTree,
  byArchivedRecent,
  byRecent,
  csvTable,
  delimiterOf,
  downloadFileName,
  isArchived,
  isEditedOnDisk,
  matchesQuery,
  suggestedRestorePath,
  treeOrder,
  viewerLinkKey,
  type ArtifactTreeNode,
} from "./model.ts";

const PROJECT = ProjectId.make("project-model");

function summary(
  path: string,
  fields: Partial<
    Pick<ArtifactSummary, "title" | "description" | "kind" | "updatedAt" | "archivedAt">
  >,
): ArtifactSummary {
  return {
    key: `path:${path}`,
    artifactId: null,
    projectId: PROJECT,
    path,
    folder: path.split("/").slice(0, -1).join("/"),
    title: path,
    description: null,
    kind: "markdown",
    mimeType: "text/markdown",
    sizeBytes: 0,
    updatedAt: "2026-12-20T12:00:00.000Z",
    revision: "a".repeat(40),
    viewerPath: `/artifacts/${PROJECT}/${path}`,
    directPath: `/api/artifacts/direct/${PROJECT}/${path}`,
    ...fields,
  };
}

const LIBRARY: readonly ArtifactSummary[] = [
  summary("travel/florida/drive.md", {
    title: "Drive itinerary",
    updatedAt: "2026-12-22T00:00:00Z",
  }),
  summary("travel/florida/companion", {
    title: "Trip Companion",
    description: "Live map and packing list",
    kind: "site",
    updatedAt: "2026-12-23T00:00:00Z",
  }),
  summary("travel/cabin/budget.csv", {
    title: "Cabin budget",
    kind: "csv",
    updatedAt: "2026-12-10T00:00:00Z",
  }),
  summary("groceries.md", { title: "Groceries", updatedAt: "2026-12-24T00:00:00Z" }),
];

function outline(nodes: readonly ArtifactTreeNode[]): unknown[] {
  return nodes.map((node) =>
    node.type === "artifact"
      ? node.artifact.title
      : { [`${node.name} (${node.count})`]: outline(node.children) },
  );
}

describe("buildFolderTree", () => {
  it("nests folders before artifacts and keeps a site as one artifact", () => {
    const tree = buildFolderTree(LIBRARY);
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
  it("matches every word against the title, path, and description", () => {
    const titles = (query: string) =>
      LIBRARY.filter((artifact) => matchesQuery(artifact, query)).map((artifact) => artifact.title);
    expect(titles("packing")).toEqual(["Trip Companion"]);
    expect(titles("florida drive")).toEqual(["Drive itinerary"]);
    expect(titles("CABIN")).toEqual(["Cabin budget"]);
    expect(titles("")).toHaveLength(4);
  });

  it("lists the most recently updated first", () => {
    expect(byRecent(LIBRARY).map((artifact) => artifact.title)).toEqual([
      "Groceries",
      "Trip Companion",
      "Drive itinerary",
      "Cabin budget",
    ]);
    expect(LIBRARY[0]!.title).toBe("Drive itinerary");
  });
});

describe("artifact details", () => {
  it("reads a dirty revision as edited on disk", () => {
    expect(isEditedOnDisk("dirty:4f2a")).toBe(true);
    expect(isEditedOnDisk("4f2a9c1")).toBe(false);
  });

  it("downloads a site as a zip named for its folder", () => {
    const site = LIBRARY.find((artifact) => artifact.kind === "site")!;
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

describe("archived artifacts", () => {
  it("tells archived artifacts apart and orders them by when they were archived", () => {
    const older = summary("a.md", { archivedAt: "2026-12-20T00:00:00Z" });
    const newer = summary("b.md", { archivedAt: "2026-12-24T00:00:00Z" });
    expect([isArchived(older), isArchived(summary("c.md", {}))]).toEqual([true, false]);
    expect(byArchivedRecent([older, newer]).map((item) => item.path)).toEqual(["b.md", "a.md"]);
  });

  it("suggests a restore path beside the original, keeping the extension", () => {
    expect(suggestedRestorePath("travel/drive.md")).toBe("travel/drive-restored.md");
    expect(suggestedRestorePath("travel/companion", "site")).toBe("travel/companion-restored");
    expect(suggestedRestorePath("travel/v1.2", "site")).toBe("travel/v1.2-restored");
    expect(suggestedRestorePath("a/b.tar.gz")).toBe("a/b.tar-restored.gz");
    expect(suggestedRestorePath(".env")).toBe(".env-restored");
    expect(suggestedRestorePath("notes")).toBe("notes-restored");
  });

  it("suggests a restore path beside an artifact that now holds a parent folder", () => {
    expect(suggestedRestorePath("converted-folder/plan.md", "markdown", ["converted-folder"])).toBe(
      "plan-restored.md",
    );
    expect(suggestedRestorePath("a/b/plan.md", "markdown", ["a/b"])).toBe("a/plan-restored.md");
    expect(suggestedRestorePath("a/b/c/plan.md", "markdown", ["a/b/c", "a/b"])).toBe(
      "a/plan-restored.md",
    );
    expect(suggestedRestorePath("trip/packing.md", "markdown", ["trip/packing.md", "trips"])).toBe(
      "trip/packing-restored.md",
    );
  });
});
