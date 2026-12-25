import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";

import { PATH_KEY_PREFIX } from "./model";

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

export function findArtifactByKey(
  items: readonly ArtifactSummary[],
  key: string,
): ArtifactSummary | null {
  if (key.startsWith(PATH_KEY_PREFIX)) {
    const path = key.slice(PATH_KEY_PREFIX.length).replace(EDGE_SLASHES, "");
    return items.find((item) => item.path === path) ?? null;
  }
  return (
    items.find((item) => item.key === key || item.artifactId === key) ??
    items.find((item) => item.path === key) ??
    null
  );
}
