import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { artifactViewerPath, type ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import { describe, expect, it } from "vite-plus/test";

import {
  artifactLinkHref,
  artifactLinkOutcome,
  artifactMarkdownLink,
  findArtifactByKey,
  parseArtifactLinkHref,
  resolveArtifactLink,
} from "./links.ts";

describe("parseArtifactLinkHref", () => {
  it("decodes the percent-encoded path keys and artifact ids agents write", () => {
    expect(parseArtifactLinkHref("t3-artifact://path%3Atravel%2Fdrive%20plan.md")?.key).toBe(
      "path:travel/drive plan.md",
    );
    expect(parseArtifactLinkHref("t3-artifact://art_01HZX")?.key).toBe("art_01HZX");
    expect(parseArtifactLinkHref("T3-ARTIFACT://art_01HZX/")?.key).toBe("art_01HZX");
  });

  it("round-trips keys with parentheses, which Markdown link targets cannot hold bare", () => {
    const key = "path:notes/plan (draft).md";
    const href = artifactLinkHref(key);
    expect(href).toBe("t3-artifact://path%3Anotes%2Fplan%20%28draft%29.md");
    expect(parseArtifactLinkHref(href)?.key).toBe(key);
  });

  it("refuses other schemes, empty keys, and broken escapes", () => {
    expect(parseArtifactLinkHref("https://example.com/x")).toBeNull();
    expect(parseArtifactLinkHref("t3-artifact://")).toBeNull();
    expect(parseArtifactLinkHref("t3-artifact://%E0%A4%A")).toBeNull();
  });
});

describe("artifactMarkdownLink", () => {
  it("gives back the link as written, with its label's brackets escaped", () => {
    const href = "t3-artifact://art_01HZX";
    expect(artifactMarkdownLink("Packing [v2]", href)).toBe(
      "[Packing \\[v2\\]](t3-artifact://art_01HZX)",
    );
  });
});

describe("findArtifactByKey", () => {
  const item = (path: string, artifactId: string | null): ArtifactSummary => ({
    key: artifactId ?? `path:${path}`,
    artifactId,
    projectId: ProjectId.make("project-links"),
    path,
    folder: path.split("/").slice(0, -1).join("/"),
    title: path,
    description: null,
    kind: "markdown",
    mimeType: "text/markdown",
    sizeBytes: 0,
    updatedAt: "2026-12-20T12:00:00.000Z",
    revision: "a".repeat(40),
    viewerPath: artifactViewerPath("project-links", path, artifactId),
    directPath: "",
  });
  const items = [item("travel/drive.md", "art_travel_drive_md"), item("notes/loose.txt", null)];

  it("finds an artifact by id, by path key, or by bare path", () => {
    expect(findArtifactByKey(items, "art_travel_drive_md")?.path).toBe("travel/drive.md");
    expect(findArtifactByKey(items, "path:travel/drive.md")?.path).toBe("travel/drive.md");
    expect(findArtifactByKey(items, "path:notes/loose.txt")?.key).toBe("path:notes/loose.txt");
    expect(findArtifactByKey(items, "notes/loose.txt")?.path).toBe("notes/loose.txt");
    expect(findArtifactByKey(items, "art_gone")).toBeNull();
  });

  it("resolves a path held by several archived artifacts to the latest archived, as the server does", () => {
    const archived = (artifactId: string, archivedAt: string) => ({
      ...item("travel/drive.md", artifactId),
      archivedAt,
    });
    const older = archived("art_a_older", "2026-12-20T00:00:00.000Z");
    const newer = archived("art_b_newer", "2026-12-24T00:00:00.000Z");
    const tied = archived("art_c_tied", "2026-12-24T00:00:00.000Z");
    const archivedItems = [older, newer, tied];
    expect(findArtifactByKey(archivedItems, "path:travel/drive.md")?.artifactId).toBe(
      "art_b_newer",
    );
    expect(findArtifactByKey(archivedItems, "travel/drive.md")?.artifactId).toBe("art_b_newer");
    expect(findArtifactByKey([tied, newer, older], "travel/drive.md")?.artifactId).toBe(
      "art_b_newer",
    );
    expect(findArtifactByKey(archivedItems, "art_a_older")?.artifactId).toBe("art_a_older");
    const active = item("travel/drive.md", "art_z_active");
    expect(findArtifactByKey([...archivedItems, active], "path:travel/drive.md")).toBe(active);
    expect(findArtifactByKey([...archivedItems, active], "travel/drive.md")).toBe(active);
  });
});

const MCP_PROJECT = ProjectId.make("mcp:6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b");

/** The params a router reads from a viewer path: each segment decoded once. */
function viewerParams(viewerPath: string) {
  const url = new URL(viewerPath, "http://localhost");
  const [, , projectSegment = "", ...pathSegments] = url.pathname.split("/");
  return {
    projectId: decodeURIComponent(projectSegment),
    path: pathSegments.map(decodeURIComponent).join("/"),
    id: url.searchParams.get("id"),
  };
}

describe("resolveArtifactLink", () => {
  const projects = [
    {
      id: ProjectId.make("project-scratch"),
      environmentId: EnvironmentId.make("env-a"),
      title: "Scratch",
      isScratch: true,
    },
    {
      id: ProjectId.make("project-family"),
      environmentId: EnvironmentId.make("env-b"),
      title: "Family",
    },
    {
      id: MCP_PROJECT,
      environmentId: EnvironmentId.make("env-b"),
      title: "Agent project",
    },
  ];

  it("opens a viewer link in the environment that holds its project, by id first", () => {
    expect(
      resolveArtifactLink(projects, {
        projectId: "project-family",
        path: "travel/drive.md/",
        id: "art_1",
      }),
    ).toEqual({
      environmentId: "env-b",
      projectId: "project-family",
      projectName: "Family",
      artifactKey: "art_1",
    });
    expect(
      resolveArtifactLink(projects, {
        projectId: "project-family",
        path: "travel/drive.md",
        id: null,
      })?.artifactKey,
    ).toBe("path:travel/drive.md");
  });

  it("finds nothing for a scratch project or one this T3 does not have", () => {
    expect(
      resolveArtifactLink(projects, { projectId: "project-scratch", path: "a.md", id: null }),
    ).toBeNull();
    expect(
      resolveArtifactLink(projects, { projectId: "project-elsewhere", path: "a.md", id: null }),
    ).toBeNull();
  });

  it("opens the viewer link of an mcp:<uuid> project once the router decodes its segment", () => {
    const viewerPath = artifactViewerPath(MCP_PROJECT, "notes/plan b.md", "art_1");
    expect(viewerPath).toContain("/artifacts/mcp%3A");
    expect(resolveArtifactLink(projects, viewerParams(viewerPath))).toEqual({
      environmentId: "env-b",
      projectId: MCP_PROJECT,
      projectName: "Agent project",
      artifactKey: "art_1",
    });
    expect(
      resolveArtifactLink(
        projects,
        viewerParams(artifactViewerPath(MCP_PROJECT, "notes/plan b.md")),
      )?.artifactKey,
    ).toBe("path:notes/plan b.md");
  });

  it("matches the decoded id exactly and never decodes it again", () => {
    const encoded = encodeURIComponent(MCP_PROJECT);
    expect(
      resolveArtifactLink(projects, { projectId: encoded, path: "a.md", id: null }),
    ).toBeNull();
    expect(
      resolveArtifactLink(projects, {
        projectId: decodeURIComponent(encodeURIComponent(encoded)),
        path: "a.md",
        id: null,
      }),
    ).toBeNull();
  });

  it("opens in the first environment whose copy of the project is not scratch", () => {
    const shared = ProjectId.make("project-shared");
    const candidates = [
      { id: shared, environmentId: EnvironmentId.make("env-a"), title: "A", isScratch: true },
      { id: shared, environmentId: EnvironmentId.make("env-b"), title: "B" },
      { id: shared, environmentId: EnvironmentId.make("env-c"), title: "C" },
    ];
    expect(
      resolveArtifactLink(candidates, { projectId: shared, path: "a.md", id: null }),
    ).toMatchObject({ environmentId: "env-b", projectName: "B" });
  });
});

describe("artifactLinkOutcome", () => {
  const link = {
    environmentId: EnvironmentId.make("env-b"),
    projectId: ProjectId.make("project-family"),
    projectName: "Family",
    artifactKey: "art_1",
  };

  it("opens as soon as a loaded environment holds the project, even while another is pending", () => {
    expect(artifactLinkOutcome({ link, allEnvironmentsReady: false, waitExpired: false })).toBe(
      link,
    );
  });

  it("waits for pending environments, then gives up when all load or the wait runs out", () => {
    expect(
      artifactLinkOutcome({ link: null, allEnvironmentsReady: false, waitExpired: false }),
    ).toBe("wait");
    expect(
      artifactLinkOutcome({ link: null, allEnvironmentsReady: true, waitExpired: false }),
    ).toBe("missing");
    expect(
      artifactLinkOutcome({ link: null, allEnvironmentsReady: false, waitExpired: true }),
    ).toBe("missing");
  });
});
