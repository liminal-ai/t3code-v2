/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";

export interface SiteFile {
  readonly path: string;
  readonly text: string;
}

export type ArtifactContent =
  | { readonly kind: "markdown"; readonly body: string }
  /** A folder of files, `root`, served as one page from its `index.html`. */
  | { readonly kind: "site"; readonly root: string; readonly files: readonly SiteFile[] }
  | { readonly kind: "csv"; readonly text: string }
  | { readonly kind: "pdf"; readonly src: string; readonly pageCount: number | null }
  | { readonly kind: "image"; readonly src: string }
  | {
      readonly kind: "file";
      readonly mime: string;
      readonly description: string;
      /** Unknown until the bytes exist, for files built on download. */
      readonly size: number | null;
      readonly load: () => Promise<Blob>;
    };

export type ArtifactKind = ArtifactContent["kind"];

export interface ArtifactVersion {
  readonly id: string;
  readonly author: string;
  readonly at: string;
  readonly summary: string;
  readonly content: ArtifactContent;
}

export interface Artifact {
  readonly id: string;
  readonly title: string;
  readonly folder: readonly string[];
  readonly summary: string;
  /** Newest first; the first is what the artifact shows now. */
  readonly versions: readonly [ArtifactVersion, ...ArtifactVersion[]];
}

export function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function currentContent(artifact: Artifact): ArtifactContent {
  return artifact.versions[0].content;
}

function updatedAt(artifact: Artifact): string {
  return artifact.versions[0].at;
}

export function folderLabel(folder: readonly string[]): string {
  return folder.join(" / ");
}

export function parseFolderPath(path: string): readonly string[] {
  return path
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function hasTasks(markdown: string): boolean {
  return /^\s*[-*] \[[ xX]\]/m.test(markdown);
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

export function typeLabel(artifact: Artifact): string {
  const content = currentContent(artifact);
  switch (content.kind) {
    case "markdown":
      return hasTasks(content.body) ? "Checklist" : "Document";
    case "site":
      return "Site";
    case "csv":
      return "CSV";
    case "pdf":
      return "PDF";
    case "image":
      return "Image";
    case "file":
      return extensionOf(artifact.title).toUpperCase() || "File";
  }
}

export function extensionOf(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name);
  return match ? match[1]! : "";
}

const DOWNLOAD_EXTENSION: Partial<Record<ArtifactKind, string>> = {
  markdown: "md",
  csv: "csv",
  pdf: "pdf",
  site: "zip",
};

export function downloadFileName(artifact: Artifact): string {
  const extension = DOWNLOAD_EXTENSION[currentContent(artifact).kind];
  if (!extension || extensionOf(artifact.title).toLowerCase() === extension) return artifact.title;
  return `${artifact.title}.${extension}`;
}

export function matchesQuery(artifact: Artifact, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    artifact.title,
    folderLabel(artifact.folder),
    typeLabel(artifact),
    artifact.summary,
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

export function byRecent(artifacts: readonly Artifact[]): readonly Artifact[] {
  return artifacts.toSorted((a, b) => updatedAt(b).localeCompare(updatedAt(a)));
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
  | { readonly type: "artifact"; readonly artifact: Artifact; readonly depth: number };

/** Folders before artifacts, each in the order the library first lists them. */
export function buildFolderTree(
  artifacts: readonly Artifact[],
  depth = 0,
): readonly ArtifactTreeNode[] {
  const folders = new Map<string, Artifact[]>();
  const leaves: ArtifactTreeNode[] = [];
  for (const artifact of artifacts) {
    const name = artifact.folder[depth];
    if (name === undefined) {
      leaves.push({ type: "artifact", artifact, depth });
      continue;
    }
    const members = folders.get(name) ?? [];
    members.push(artifact);
    folders.set(name, members);
  }
  return [
    ...Array.from(folders, ([name, members]): ArtifactTreeNode => {
      const first = members[0]!;
      return {
        type: "folder",
        path: folderLabel(first.folder.slice(0, depth + 1)),
        name,
        depth,
        count: members.length,
        children: buildFolderTree(members, depth + 1),
      };
    }),
    ...leaves,
  ];
}

/** Artifacts in the order the tree shows them, collapsed folders included. */
export function treeOrder(nodes: readonly ArtifactTreeNode[]): readonly Artifact[] {
  return nodes.flatMap((node) =>
    node.type === "artifact" ? [node.artifact] : treeOrder(node.children),
  );
}

/** Folder paths that contain the artifact, outermost first. */
export function ancestorPaths(folder: readonly string[]): readonly string[] {
  return folder.map((_, index) => folderLabel(folder.slice(0, index + 1)));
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

export interface CsvTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
  /** Per column: whether every filled cell is a number. */
  readonly numeric: readonly boolean[];
  /** Per numeric column, its formatted sum. */
  readonly totals: readonly (string | null)[];
}

const NUMBER_CELL = /^-?\$?[\d,]+(?:\.\d+)?$/;

export function parseNumberCell(cell: string): number | null {
  const trimmed = cell.trim();
  return NUMBER_CELL.test(trimmed) ? Number(trimmed.replace(/[$,]/g, "")) : null;
}

export function csvTable(text: string): CsvTable {
  const [header = [], ...rows] = parseDelimitedPreview(text, ",", { maxRows: 10_000 }).rows;
  const numeric = header.map((_, column) => {
    const cells = rows.map((row) => row[column]?.trim() ?? "").filter(Boolean);
    return cells.length > 0 && cells.every((cell) => parseNumberCell(cell) !== null);
  });
  const totals = header.map((_, column) => {
    if (!numeric[column]) return null;
    const cells = rows.map((row) => row[column] ?? "");
    const sum = cells.reduce((total, cell) => total + (parseNumberCell(cell) ?? 0), 0);
    const currency = cells.some((cell) => cell.includes("$"));
    const decimals = cells.some((cell) => /\.\d/.test(cell)) ? 2 : 0;
    const formatted = sum.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    return currency ? `$${formatted}` : formatted;
  });
  return { header, rows, numeric, totals };
}

export interface SiteTheme {
  readonly scheme: "light" | "dark";
  readonly tokens: Readonly<Record<string, string>>;
}

const DATA_URL_TYPES: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  json: "application/json",
};

/** The frame takes theme changes in place, so a site keeps its state when T3 switches theme. */
export const SITE_THEME_MESSAGE = "t3-site-theme";
/** The frame reports its page height, so the document scrolls instead of the frame. */
export const SITE_HEIGHT_MESSAGE = "t3-site-height";

/**
 * One self-contained page for a sandboxed `srcdoc` frame, which can load nothing relative:
 * stylesheets and scripts go inline, images become data URLs, and `fetch` of a site path
 * answers from the folder.
 */
export function siteDocument(files: readonly SiteFile[], theme: SiteTheme): string {
  const byPath = new Map(files.map((file) => [file.path, file.text]));
  const data = Object.fromEntries(
    files.filter((file) => !/\.(?:html|css|js)$/.test(file.path)).map((f) => [f.path, f.text]),
  );
  const tokens = Object.entries(theme.tokens)
    .map(([name, value]) => `--${name}:${value};`)
    .join("");
  const boot =
    `<style>:root{color-scheme:${theme.scheme};${tokens}}</style>` +
    `<script>const siteFiles=${JSON.stringify(data).replace(/</g, "\\u003c")};` +
    `const folderFetch=window.fetch.bind(window);` +
    `window.fetch=(input,init)=>typeof input==="string"&&input in siteFiles` +
    `?Promise.resolve(new Response(siteFiles[input])):folderFetch(input,init);` +
    `addEventListener("message",(event)=>{if(event.source!==parent||event.data?.type!=="${SITE_THEME_MESSAGE}")return;` +
    `const root=document.documentElement.style;root.colorScheme=event.data.theme.scheme;` +
    `for(const[name,value]of Object.entries(event.data.theme.tokens))root.setProperty("--"+name,value);});` +
    `new ResizeObserver(()=>parent.postMessage({type:"${SITE_HEIGHT_MESSAGE}",` +
    `height:Math.ceil(document.documentElement.getBoundingClientRect().height)},"*"))` +
    `.observe(document.documentElement);</script>`;
  return (byPath.get("index.html") ?? "")
    .replace(/<link rel="stylesheet" href="([^"]+)">/g, (tag, path: string) =>
      byPath.has(path) ? `<style>${byPath.get(path)}</style>` : tag,
    )
    .replace(/<script src="([^"]+)"><\/script>/g, (tag, path: string) =>
      byPath.has(path) ? `<script>${byPath.get(path)}</script>` : tag,
    )
    .replace(/src="([^"]+)"/g, (attribute, path: string) => {
      const type = DATA_URL_TYPES[extensionOf(path)];
      const text = byPath.get(path);
      return type && text !== undefined
        ? `src="data:${type};charset=utf-8,${encodeURIComponent(text)}"`
        : attribute;
    })
    .replace("<head>", `<head>${boot}`);
}

export interface PdfPage {
  readonly heading: string;
  readonly lines: readonly string[];
}

function pdfText(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?").replace(/[\\()]/g, "\\$&");
}

function wrap(line: string, width: number): readonly string[] {
  if (line.length <= width) return [line];
  const out: string[] = [];
  let current = "";
  for (const word of line.split(" ")) {
    if (current && current.length + word.length + 1 > width) {
      out.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  return [...out, current];
}

/** The source of a valid letter-size PDF in the standard Helvetica fonts, one page per entry. */
export function buildPdf(title: string, pages: readonly PdfPage[]): string {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${5 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  pages.forEach((page, index) => {
    const lines = page.lines.flatMap((line) => wrap(line, 92));
    const stream = [
      `BT /F2 18 Tf 72 716 Td (${pdfText(page.heading)}) Tj ET`,
      "0.8 G 0.6 w 72 704 m 540 704 l S",
      `BT /F1 11 Tf 15 TL 72 680 Td ${lines.map((line) => `(${pdfText(line)}) Tj T*`).join(" ")} ET`,
      `BT /F1 8 Tf 0.45 g 72 40 Td (${pdfText(`${title}  |  Page ${index + 1} of ${pages.length}`)}) Tj ET`,
    ].join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + index * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  });
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

export async function contentFromFile(file: File): Promise<ArtifactContent> {
  const extension = extensionOf(file.name).toLowerCase();
  if (extension === "md" || extension === "markdown" || extension === "txt") {
    return { kind: "markdown", body: await file.text() };
  }
  if (extension === "csv") return { kind: "csv", text: await file.text() };
  if (file.type === "application/pdf" || extension === "pdf") {
    return { kind: "pdf", src: URL.createObjectURL(file), pageCount: null };
  }
  if (file.type.startsWith("image/")) return { kind: "image", src: URL.createObjectURL(file) };
  return {
    kind: "file",
    mime: file.type || "application/octet-stream",
    description: "Uploaded from this computer.",
    size: file.size,
    load: async () => file,
  };
}

export async function artifactBlob(artifact: Artifact): Promise<Blob> {
  const content = currentContent(artifact);
  switch (content.kind) {
    case "markdown":
      return new Blob([content.body], { type: "text/markdown;charset=utf-8" });
    case "csv":
      return new Blob([content.text], { type: "text/csv;charset=utf-8" });
    case "pdf":
    case "image":
      return (await fetch(content.src)).blob();
    case "file":
      return content.load();
    case "site": {
      const { default: JSZip } = await import("jszip");
      const zip = new JSZip();
      for (const file of content.files) zip.file(`${content.root}/${file.path}`, file.text);
      return zip.generateAsync({ type: "blob" });
    }
  }
}
