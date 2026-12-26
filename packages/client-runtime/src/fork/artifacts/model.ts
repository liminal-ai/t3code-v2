/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { ArtifactKind, ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";

const DIRTY_REVISION_PREFIX = "dirty:";

/** Files on disk differ from the last commit holding the artifact. */
export function isEditedOnDisk(revision: string): boolean {
  return revision.startsWith(DIRTY_REVISION_PREFIX);
}

export function folderSegments(folder: string): readonly string[] {
  return folder
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function folderLabel(folder: string): string {
  return folderSegments(folder).join(" / ");
}

export function joinArtifactPath(folder: string, name: string): string {
  return [...folderSegments(folder), ...folderSegments(name)].join("/");
}

function baseName(path: string): string {
  return path.split("/").at(-1) ?? path;
}

/** A leading `# Heading` becomes the page title; `offset` maps body positions back. */
export function splitTitle(markdown: string): {
  readonly title: string | null;
  readonly body: string;
  readonly offset: number;
} {
  const match = /^# (.+)\n+/.exec(markdown);
  return match
    ? { title: match[1]!.trim(), body: markdown.slice(match[0].length), offset: match[0].length }
    : { title: null, body: markdown, offset: 0 };
}

const KIND_LABELS: Record<ArtifactKind, string> = {
  markdown: "Document",
  html: "HTML",
  site: "Site",
  image: "Image",
  pdf: "PDF",
  csv: "CSV",
  json: "JSON",
  text: "Text",
  binary: "File",
};

export function typeLabel(artifact: Pick<ArtifactSummary, "kind" | "path">): string {
  if (artifact.kind !== "binary") return KIND_LABELS[artifact.kind];
  return extensionOf(artifact.path).toUpperCase() || KIND_LABELS.binary;
}

function extensionOf(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name);
  return match ? match[1]! : "";
}

export function isEditableKind(kind: ArtifactKind): boolean {
  return kind === "markdown" || kind === "html" || kind === "text" || kind === "json";
}

export function servesFromGrant(kind: ArtifactKind): boolean {
  return kind === "html" || kind === "site" || kind === "pdf" || kind === "image";
}

export function downloadFileName(artifact: Pick<ArtifactSummary, "kind" | "path">): string {
  const name = baseName(artifact.path);
  return artifact.kind === "site" ? `${name}.zip` : name;
}

export function matchesQuery(
  artifact: Pick<ArtifactSummary, "title" | "path" | "description">,
  query: string,
): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [artifact.title, artifact.path, artifact.description ?? ""]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

export function byRecent<T extends Pick<ArtifactSummary, "updatedAt">>(
  artifacts: readonly T[],
): readonly T[] {
  return [...artifacts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function isArchived(artifact: Pick<ArtifactSummary, "archivedAt">): boolean {
  return artifact.archivedAt !== undefined;
}

export function byArchivedRecent<T extends Pick<ArtifactSummary, "archivedAt">>(
  artifacts: readonly T[],
): readonly T[] {
  return [...artifacts].sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
}

/** When an artifact now sits at a parent folder, the suggestion goes beside the highest one. */
export function suggestedRestorePath(
  path: string,
  kind?: ArtifactKind,
  occupiedPaths: readonly string[] = [],
): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const blocking = occupiedPaths
    .filter((occupied) => path.startsWith(`${occupied}/`))
    .sort((a, b) => a.length - b.length)[0];
  const parent = blocking ?? path;
  const folder = parent.slice(0, parent.lastIndexOf("/") + 1);
  const dot = kind === "site" ? -1 : name.lastIndexOf(".");
  return dot > 0
    ? `${folder}${name.slice(0, dot)}-restored${name.slice(dot)}`
    : `${folder}${name}-restored`;
}

export type ArtifactTreeNode =
  | {
      readonly type: "folder";
      readonly path: string;
      readonly name: string;
      readonly depth: number;
      readonly count: number;
      readonly children: readonly ArtifactTreeNode[];
    }
  | { readonly type: "artifact"; readonly artifact: ArtifactSummary; readonly depth: number };

/** Folders before artifacts, each sorted by name; a site is one artifact, not a folder. */
export function buildFolderTree(
  artifacts: readonly ArtifactSummary[],
  depth = 0,
): readonly ArtifactTreeNode[] {
  const folders = new Map<string, ArtifactSummary[]>();
  const leaves: ArtifactTreeNode[] = [];
  for (const artifact of artifacts) {
    const name = folderSegments(artifact.folder)[depth];
    if (name === undefined) {
      leaves.push({ type: "artifact", artifact, depth });
      continue;
    }
    const members = folders.get(name) ?? [];
    members.push(artifact);
    folders.set(name, members);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  return [
    ...Array.from(folders)
      .sort(([a], [b]) => byName(a, b))
      .map(([name, members]): ArtifactTreeNode => {
        const first = members[0]!;
        return {
          type: "folder",
          path: folderSegments(first.folder)
            .slice(0, depth + 1)
            .join("/"),
          name,
          depth,
          count: members.length,
          children: buildFolderTree(members, depth + 1),
        };
      }),
    ...leaves.sort((a, b) =>
      a.type === "artifact" && b.type === "artifact"
        ? byName(a.artifact.title, b.artifact.title)
        : 0,
    ),
  ];
}

/** Artifacts in the order the tree shows them, collapsed folders included. */
export function treeOrder(nodes: readonly ArtifactTreeNode[]): readonly ArtifactSummary[] {
  return nodes.flatMap((node) =>
    node.type === "artifact" ? [node.artifact] : treeOrder(node.children),
  );
}

export function ancestorPaths(folder: string): readonly string[] {
  const segments = folderSegments(folder);
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
}

const RELATIVE_UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 31_536_000],
  ["month", 2_592_000],
  ["week", 604_800],
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];
const relativeTime = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function timeAgo(iso: string, nowMs: number): string {
  const seconds = (Date.parse(iso) - nowMs) / 1000;
  for (const [unit, size] of RELATIVE_UNITS) {
    if (Math.abs(seconds) >= size) return relativeTime.format(Math.round(seconds / size), unit);
  }
  return "just now";
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} bytes`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export interface CsvTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
  /** Per column: whether every filled cell is a number. */
  readonly numeric: readonly boolean[];
  /** Rows, columns, or long cells were cut to keep the preview small. */
  readonly truncated: boolean;
}

export type TableDelimiter = "," | "\t";

export function delimiterOf(artifact: Pick<ArtifactSummary, "path" | "mimeType">): TableDelimiter {
  return filePreviewDelimiter({ name: artifact.path, mimeType: artifact.mimeType }) === "\t"
    ? "\t"
    : ",";
}

const NUMBER_CELL = /^-?\$?[\d,]+(?:\.\d+)?$/;

export function parseNumberCell(cell: string): number | null {
  const trimmed = cell.trim();
  return NUMBER_CELL.test(trimmed) ? Number(trimmed.replace(/[$,]/g, "")) : null;
}

export function csvTable(text: string, delimiter: TableDelimiter = ","): CsvTable {
  const preview = parseDelimitedPreview(text, delimiter, { maxRows: 10_000 });
  const [header = [], ...rows] = preview.rows;
  const numeric = header.map((_, column) => {
    const cells = rows.map((row) => row[column]?.trim() ?? "").filter(Boolean);
    return cells.length > 0 && cells.every((cell) => parseNumberCell(cell) !== null);
  });
  return { header, rows, numeric, truncated: preview.truncated };
}

export function formatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function decodeBase64Text(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export const PATH_KEY_PREFIX = "path:";

/** The key a viewer link names: its artifact id when it has one, else its path. */
export function viewerLinkKey(path: string, artifactId: string | null): string {
  return artifactId ?? `${PATH_KEY_PREFIX}${path}`;
}
