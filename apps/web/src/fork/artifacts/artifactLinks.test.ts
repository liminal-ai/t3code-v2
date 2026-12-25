import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { artifactLinkOutcome, resolveArtifactLink } from "./artifactLinkRoute";
import { createFakeArtifactsClient } from "./artifacts.testkit";
import {
  artifactLinkHref,
  artifactMarkdownLink,
  findArtifactByKey,
  parseArtifactLinkHref,
} from "./artifactLinks";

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
  const { client } = createFakeArtifactsClient(
    [{ path: "travel/drive.md" }, { path: "notes/loose.txt", untracked: true }],
    ProjectId.make("project-links"),
  );

  it("finds an artifact by id, by path key, or by bare path", async () => {
    const { items } = await client.list(ProjectId.make("project-links"));
    expect(findArtifactByKey(items, "art_travel_drive_md")?.path).toBe("travel/drive.md");
    expect(findArtifactByKey(items, "path:travel/drive.md")?.path).toBe("travel/drive.md");
    expect(findArtifactByKey(items, "path:notes/loose.txt")?.key).toBe("path:notes/loose.txt");
    expect(findArtifactByKey(items, "notes/loose.txt")?.path).toBe("notes/loose.txt");
    expect(findArtifactByKey(items, "art_gone")).toBeNull();
  });
});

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
