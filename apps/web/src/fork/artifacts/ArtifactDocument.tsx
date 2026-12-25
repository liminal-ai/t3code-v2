/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  ArrowDownIcon,
  ArrowUpIcon,
  DownloadIcon,
  FolderCodeIcon,
  PresentationIcon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { FileSurfaceLoading } from "~/components/files/fileSurfaceChrome";
import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { ArtifactIcon } from "./ArtifactIcon";
import type { ThreadInfo } from "./artifactsStore";
import {
  artifactBlob,
  csvTable,
  downloadFileName,
  parseNumberCell,
  splitTitle,
  timeAgo,
  typeLabel,
  type Artifact,
  type ArtifactContent,
  type ArtifactVersion,
} from "./model";
import { SiteFrame } from "./SiteArtifact";

const PdfViewer = lazy(() => import("~/components/files/PdfViewer"));

export async function downloadArtifact(artifact: Artifact): Promise<void> {
  const url = URL.createObjectURL(await artifactBlob(artifact));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = downloadFileName(artifact);
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} bytes`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function measureClass(kind: ArtifactContent["kind"], fullWidth: boolean): string {
  if (kind === "markdown") return fullWidth ? "max-w-[820px]" : "max-w-[680px]";
  return fullWidth ? "max-w-none" : "max-w-[1000px]";
}

function MarkdownView(props: {
  readonly body: string;
  readonly offset: number;
  readonly onToggleTask: ((markerOffset: number, checked: boolean) => void) | null;
}) {
  const { onToggleTask, offset } = props;
  return (
    <ChatMarkdown
      text={props.body}
      cwd={undefined}
      isStreaming={false}
      className="text-base leading-7"
      onTaskListChange={
        onToggleTask
          ? ({ markerOffset, checked }) => onToggleTask(markerOffset + offset, checked)
          : undefined
      }
    />
  );
}

function CsvView(props: { readonly text: string }) {
  const table = csvTable(props.text);
  const [sort, setSort] = useState<{ column: number; direction: 1 | -1 } | null>(null);
  const rows = sort
    ? table.rows.toSorted((a, b) => {
        const left = a[sort.column] ?? "";
        const right = b[sort.column] ?? "";
        const order = table.numeric[sort.column]
          ? (parseNumberCell(left) ?? 0) - (parseNumberCell(right) ?? 0)
          : left.localeCompare(right);
        return order * sort.direction;
      })
    : table.rows;
  const hasTotals = table.totals.some((total) => total !== null);
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full border-collapse text-sm tabular-nums">
        <thead>
          <tr className="border-b bg-muted/60">
            {table.header.map((name, column) => {
              const active = sort?.column === column;
              return (
                <th
                  key={name}
                  scope="col"
                  aria-sort={active ? (sort.direction === 1 ? "ascending" : "descending") : "none"}
                  className={cn("p-0 font-medium", table.numeric[column] && "text-end")}
                >
                  <button
                    type="button"
                    className={cn(
                      "inline-flex w-full items-center gap-1 px-3 py-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      table.numeric[column] && "justify-end",
                    )}
                    onClick={() =>
                      setSort(
                        active && sort.direction === 1
                          ? { column, direction: -1 }
                          : active
                            ? null
                            : { column, direction: 1 },
                      )
                    }
                  >
                    {name}
                    {active ? (
                      sort.direction === 1 ? (
                        <ArrowUpIcon aria-hidden className="size-3" />
                      ) : (
                        <ArrowDownIcon aria-hidden className="size-3" />
                      )
                    ) : null}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.join("\u0000")} className="border-b last:border-b-0">
              {table.header.map((name, column) => (
                <td
                  key={name}
                  className={cn(
                    "px-3 py-2 align-top",
                    table.numeric[column] ? "text-end" : column === 0 && "font-medium",
                  )}
                >
                  {row[column]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {hasTotals ? (
          <tfoot>
            <tr className="border-t bg-muted/40 font-semibold">
              {table.totals.map((total, column) => (
                <td
                  key={table.header[column]}
                  className={cn("px-3 py-2", table.numeric[column] && "text-end")}
                >
                  {column === 0 ? "Total" : total}
                </td>
              ))}
            </tr>
          </tfoot>
        ) : null}
      </table>
      <p className="border-t px-3 py-1.5 text-2xs text-muted-foreground">
        {table.rows.length} rows · {table.header.length} columns
      </p>
    </div>
  );
}

function ImageView(props: { readonly src: string; readonly title: string }) {
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  return (
    <div className="flex flex-col gap-2">
      <ToggleGroup
        className="self-end"
        aria-label="Zoom"
        value={[zoom]}
        onValueChange={(value) => {
          const [next] = value;
          if (next === "fit" || next === "actual") setZoom(next);
        }}
      >
        <Toggle value="fit">Fit</Toggle>
        <Toggle value="actual">100%</Toggle>
      </ToggleGroup>
      <div className="grid min-h-80 place-items-center overflow-auto rounded-xl border bg-muted/50 p-4 scrollbar-gutter-both">
        <img
          src={props.src}
          alt={props.title}
          className={zoom === "fit" ? "max-h-[60vh] max-w-full" : "max-w-none"}
          style={zoom === "actual" ? { width: "auto", height: "auto" } : undefined}
        />
      </div>
    </div>
  );
}

function PdfView(props: { readonly src: string; readonly title: string }) {
  return (
    <div className="flex min-h-[560px] flex-1 flex-col overflow-hidden rounded-xl border">
      <Suspense fallback={<FileSurfaceLoading />}>
        <PdfViewer src={props.src} title={props.title} isLocalFile />
      </Suspense>
    </div>
  );
}

function FileView(props: {
  readonly artifact: Artifact;
  readonly content: Extract<ArtifactContent, { kind: "file" }>;
  readonly attachedTo: readonly ThreadInfo[];
}) {
  return (
    <div className="flex flex-col gap-4 rounded-xl border bg-card p-5 sm:flex-row sm:items-start">
      <div className="grid size-16 shrink-0 place-items-center rounded-xl bg-muted">
        <ArtifactIcon artifact={props.artifact} className="size-7 text-muted-foreground" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{props.artifact.title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{props.content.description}</p>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm [&_dd]:min-w-0 [&_dd]:truncate [&_dt]:text-muted-foreground">
          <dt>Type</dt>
          <dd>
            {typeLabel(props.artifact)} · {props.content.mime}
          </dd>
          {props.content.size === null ? null : (
            <>
              <dt>Size</dt>
              <dd>{formatBytes(props.content.size)}</dd>
            </>
          )}
          <dt>Attached to</dt>
          <dd>
            {props.attachedTo.length
              ? props.attachedTo.map((thread) => thread.title).join(", ")
              : "No threads"}
          </dd>
        </dl>
        <p className="mt-4 text-xs text-muted-foreground">
          T3 does not preview this kind of file. Download it to open it in another app.
        </p>
      </div>
      <Button variant="outline" size="sm" onClick={() => void downloadArtifact(props.artifact)}>
        <DownloadIcon />
        Download
      </Button>
    </div>
  );
}

export function ArtifactDocument(props: {
  readonly artifact: Artifact;
  /** The version on screen; the first is current, and the rest are read only. */
  readonly version: ArtifactVersion;
  readonly eyebrow: string;
  /** The agent that showed this artifact, so it reads apart from the user's own browsing. */
  readonly presentedBy: string | null;
  readonly attachedTo: readonly ThreadInfo[];
  readonly activeThreadKey: string | null;
  readonly fullWidth: boolean;
  readonly nowMs: number;
  readonly banner: ReactNode;
  readonly onToggleTask: (markerOffset: number, checked: boolean) => void;
  readonly onOpenSiteFiles: () => void;
}) {
  const { artifact, version } = props;
  const content = version.content;
  const isCurrent = version.id === artifact.versions[0].id;
  const markdown = content.kind === "markdown" ? splitTitle(content.body) : null;
  const tall = content.kind === "site" || content.kind === "pdf";
  const badge = content.kind === "markdown" ? null : typeLabel(artifact);
  return (
    <div
      className={cn(
        "mx-auto flex w-full flex-col px-5 pt-6 pb-10 sm:px-8",
        tall && "min-h-full",
        measureClass(content.kind, props.fullWidth),
      )}
    >
      {props.banner}
      <header className="mb-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-3xs font-semibold tracking-widest text-primary uppercase">
            {props.eyebrow}
          </p>
          {props.presentedBy ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/8 px-2 py-px text-2xs text-foreground">
              <PresentationIcon aria-hidden className="size-3 text-primary" />
              Shown by {props.presentedBy} · sample
            </span>
          ) : null}
        </div>
        <h1 className="mt-1.5 font-serif text-3xl leading-tight font-medium tracking-tight text-balance text-foreground">
          {markdown?.title ?? artifact.title}
        </h1>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
          <span>
            Updated {timeAgo(version.at, props.nowMs)} by {version.author}
          </span>
          {badge ? (
            <span className="rounded border px-1.5 py-px text-3xs font-medium tracking-wide uppercase">
              {badge}
            </span>
          ) : null}
          {content.kind === "pdf" && content.pageCount ? (
            <span>{content.pageCount} pages</span>
          ) : null}
          {content.kind === "site" ? (
            <Button size="micro" variant="outline" onClick={props.onOpenSiteFiles}>
              <FolderCodeIcon />
              Site files ({content.files.length})
            </Button>
          ) : null}
        </div>
        {props.attachedTo.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>Attached to</span>
            {props.attachedTo.map((thread) => (
              <span
                key={thread.key}
                className={cn(
                  "max-w-56 truncate rounded-full border px-2 py-px",
                  thread.key === props.activeThreadKey &&
                    "border-primary/40 bg-primary/8 text-foreground",
                )}
              >
                {thread.title}
              </span>
            ))}
          </div>
        ) : null}
      </header>
      {(() => {
        switch (content.kind) {
          case "markdown":
            return (
              <MarkdownView
                body={markdown!.body}
                offset={markdown!.offset}
                onToggleTask={isCurrent ? props.onToggleTask : null}
              />
            );
          case "site":
            return <SiteFrame title={artifact.title} files={content.files} />;
          case "csv":
            return <CsvView text={content.text} />;
          case "pdf":
            return <PdfView src={content.src} title={artifact.title} />;
          case "image":
            return <ImageView src={content.src} title={artifact.title} />;
          case "file":
            return <FileView artifact={artifact} content={content} attachedTo={props.attachedTo} />;
        }
      })()}
    </div>
  );
}
