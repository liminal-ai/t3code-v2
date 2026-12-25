import { extensionOf, slug, type Artifact } from "./model";

/** `t3-artifact://<ref>?project=<name>`, where `ref` is an artifact's id, slug or project path. */
export interface ArtifactLink {
  readonly ref: string;
  /** The project the link names, when it names one; otherwise the thread's own. */
  readonly project: string | null;
}

const ARTIFACT_HREF = /^t3-artifact:\/\/([^?#]*)(?:\?([^#]*))?(?:#.*)?$/i;
const EDGE_SLASHES = /^\/+|\/+$/g;
const DOCUMENT_SUFFIX = /\.(?:md|markdown|html?)$/i;

export function parseArtifactLinkHref(href: string): ArtifactLink | null {
  const match = ARTIFACT_HREF.exec(href.trim());
  if (!match) return null;
  let ref: string;
  try {
    ref = decodeURIComponent(match[1]!).replace(EDGE_SLASHES, "").trim();
  } catch {
    return null;
  }
  if (!ref) return null;
  const project = new URLSearchParams(match[2] ?? "").get("project")?.trim() || null;
  return { ref, project };
}

function withoutExtension(name: string): string {
  const extension = extensionOf(name);
  return extension ? name.slice(0, -extension.length - 1) : name;
}

function normalizePath(path: string): string {
  return path
    .split("/")
    .map((part) => part.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .join("/")
    .toLowerCase();
}

function matchKeys(artifact: Artifact): ReadonlySet<string> {
  const path = normalizePath([...artifact.folder, artifact.title].join("/"));
  return new Set([
    artifact.id,
    slug(artifact.title),
    slug(withoutExtension(artifact.title)),
    path,
    withoutExtension(path),
  ]);
}

/**
 * Finds the artifact a link means by its exact id first, then by slug or project path, ignoring
 * case and edge slashes, then once more without a `.md` or `.html` suffix.
 */
export function resolveArtifactByRef(library: readonly Artifact[], ref: string): Artifact | null {
  const wanted = normalizePath(ref);
  if (!wanted) return null;
  const exact = library.find((artifact) => artifact.id === wanted);
  if (exact) return exact;
  const find = (candidate: string) => {
    const keys = candidate.includes("/") ? [candidate] : [candidate, slug(candidate)];
    return library.find((artifact) => keys.some((key) => matchKeys(artifact).has(key))) ?? null;
  };
  const bare = wanted.replace(DOCUMENT_SUFFIX, "");
  return find(wanted) ?? (bare !== wanted ? find(bare) : null);
}
