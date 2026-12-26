import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";

import { PATH_KEY_PREFIX, viewerLinkKey } from "./model.ts";

/** `t3-artifact://<key>`: a reference to an artifact of the thread's project, not membership. */
export interface ArtifactLink {
  /** An artifact id (`art_…`), a `path:<path>` key, or a bare project path. */
  readonly key: string;
  readonly href: string;
}

const ARTIFACT_HREF = /^t3-artifact:\/\/([^?#]*)(?:[?#].*)?$/i;
const EDGE_SLASHES = /^\/+|\/+$/g;
const PAREN = /[()]/g;

export function parseArtifactLinkHref(href: string): ArtifactLink | null {
  const trimmed = href.trim();
  const match = ARTIFACT_HREF.exec(trimmed);
  if (!match) return null;
  let key: string;
  try {
    key = decodeURIComponent(match[1]!).replace(EDGE_SLASHES, "").trim();
  } catch {
    return null;
  }
  return key ? { key, href: trimmed } : null;
}

export function artifactLinkHref(key: string): string {
  const encoded = encodeURIComponent(key).replace(
    PAREN,
    (paren) => `%${paren.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `t3-artifact://${encoded}`;
}

function escapeLabel(label: string): string {
  return label.replace(/\s+/g, " ").replace(/[\\[\]]/g, "\\$&");
}

/** The Markdown an agent writes for an artifact, which copying a reply gives back. */
export function artifactMarkdownLink(label: string, href: string): string {
  return `[${escapeLabel(label)}](${href})`;
}

/**
 * The artifact at `path`: the active one, else the one archived last there, with ties going to the
 * lowest id, as the server resolves a path.
 */
function findArtifactByPath(
  items: readonly ArtifactSummary[],
  path: string,
): ArtifactSummary | null {
  let latest: ArtifactSummary | null = null;
  for (const item of items) {
    if (item.path !== path) continue;
    if (item.archivedAt === undefined) return item;
    const later =
      latest === null ||
      item.archivedAt > latest.archivedAt! ||
      (item.archivedAt === latest.archivedAt && item.key < latest.key);
    if (later) latest = item;
  }
  return latest;
}

export function findArtifactByKey(
  items: readonly ArtifactSummary[],
  key: string,
): ArtifactSummary | null {
  if (key.startsWith(PATH_KEY_PREFIX)) {
    return findArtifactByPath(items, key.slice(PATH_KEY_PREFIX.length).replace(EDGE_SLASHES, ""));
  }
  return (
    items.find((item) => item.key === key || item.artifactId === key) ??
    findArtifactByPath(items, key)
  );
}

interface LinkProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly isScratch?: boolean | undefined;
}

export interface ResolvedArtifactLink {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly artifactKey: string;
}

/**
 * A viewer link (`/artifacts/<projectId>/<path>?id=<artifactId>`) in the project that holds it.
 * `link.projectId` is the route segment decoded once, so an id such as `mcp:<uuid>` matches as is.
 */
export function resolveArtifactLink(
  projects: ReadonlyArray<LinkProject>,
  link: { readonly projectId: string; readonly path: string; readonly id: string | null },
): ResolvedArtifactLink | null {
  const project = projects.find(
    (candidate) => candidate.id === link.projectId && !candidate.isScratch,
  );
  if (!project) return null;
  return {
    environmentId: project.environmentId,
    projectId: project.id,
    projectName: project.title,
    artifactKey: viewerLinkKey(link.path.replace(EDGE_SLASHES, ""), link.id),
  };
}

/** How long a link waits for environments still loading; an offline one may never finish. */
export const ARTIFACT_LINK_WAIT_MS = 5_000;

/**
 * Opens as soon as any loaded environment holds the project. Gives up once every environment has
 * loaded without it, or once the wait runs out while one is still pending.
 */
export function artifactLinkOutcome(input: {
  readonly link: ResolvedArtifactLink | null;
  readonly allEnvironmentsReady: boolean;
  readonly waitExpired: boolean;
}): ResolvedArtifactLink | "wait" | "missing" {
  if (input.link !== null) return input.link;
  return input.allEnvironmentsReady || input.waitExpired ? "missing" : "wait";
}
