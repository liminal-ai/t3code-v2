/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { toArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import {
  csvTable,
  decodeBase64Text,
  delimiterOf,
  folderSegments,
  formatBytes,
  formatJson,
  isEditableKind,
  isEditedOnDisk,
  parseNumberCell,
  splitTitle,
  timeAgo,
  typeLabel,
  type TableDelimiter,
} from "@t3tools/client-runtime/fork/artifacts-model";
import type { ArtifactReadResult, ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  DownloadIcon,
  FolderCodeIcon,
  HardDriveIcon,
  PencilIcon,
  PresentationIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { FileSurfaceLoading } from "~/components/files/fileSurfaceChrome";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { ArtifactIcon } from "./ArtifactIcon";
import { ArtifactFrame } from "./SiteArtifact";

const PdfViewer = lazy(() => import("~/components/files/PdfViewer"));

function textOf(read: ArtifactReadResult): string | null {
  if (read.content === undefined) return null;
  return read.encoding === "base64" ? decodeBase64Text(read.content) : read.content;
}

function measureClass(kind: ArtifactSummary["kind"], fullWidth: boolean): string {
  if (kind === "markdown") return fullWidth ? "max-w-[820px]" : "max-w-[680px]";
  return fullWidth ? "max-w-none" : "max-w-[1000px]";
}

function CsvView(props: { readonly text: string; readonly delimiter: TableDelimiter }) {
  const table = csvTable(props.text, props.delimiter);
  const [sort, setSort] = useState<{ column: number; direction: 1 | -1 } | null>(null);
  const columns = table.header.map((name, column) => ({ name, column }));
  const numbered = table.rows.map((cells, row) => ({ cells, row }));
  const rows = sort
    ? numbered.toSorted(({ cells: a }, { cells: b }) => {
        const left = a[sort.column] ?? "";
        const right = b[sort.column] ?? "";
        const order = table.numeric[sort.column]
          ? (parseNumberCell(left) ?? 0) - (parseNumberCell(right) ?? 0)
          : left.localeCompare(right);
        return order * sort.direction;
      })
    : numbered;
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full border-collapse text-sm tabular-nums">
        <thead>
          <tr className="border-b bg-muted/60">
            {columns.map(({ name, column }) => {
              const active = sort?.column === column;
              return (
                <th
                  key={column}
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
          {rows.map(({ cells, row }) => (
            <tr key={row} className="border-b last:border-b-0">
              {columns.map(({ column }) => (
                <td
                  key={column}
                  className={cn(
                    "px-3 py-2 align-top",
                    table.numeric[column] ? "text-end" : column === 0 && "font-medium",
                  )}
                >
                  {cells[column]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t px-3 py-1.5 text-2xs text-muted-foreground">
        {table.rows.length} rows · {table.header.length} columns
      </p>
      {table.truncated ? (
        <p role="note" className="border-t bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground">
          Showing a preview of a large table. Download to see all of it.
        </p>
      ) : null}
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
        />
      </div>
    </div>
  );
}

function PdfView(props: { readonly src: string; readonly title: string }) {
  return (
    <div className="flex min-h-[560px] flex-1 flex-col overflow-hidden rounded-xl border">
      <Suspense fallback={<FileSurfaceLoading />}>
        <PdfViewer src={props.src} title={props.title} />
      </Suspense>
    </div>
  );
}

function CodeView(props: { readonly text: string }) {
  return (
    <pre className="overflow-x-auto rounded-xl border bg-card p-4 font-mono text-xs leading-5 whitespace-pre-wrap text-foreground/90">
      {props.text}
    </pre>
  );
}

function FileCard(props: {
  readonly artifact: ArtifactSummary;
  readonly nowMs: number;
  readonly onDownload: () => void;
}) {
  const { artifact } = props;
  return (
    <div className="flex flex-col gap-4 rounded-xl border bg-card p-5 sm:flex-row sm:items-start">
      <div className="grid size-16 shrink-0 place-items-center rounded-xl bg-muted">
        <ArtifactIcon kind={artifact.kind} className="size-7 text-muted-foreground" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{artifact.path.split("/").at(-1)}</p>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm [&_dd]:min-w-0 [&_dd]:truncate [&_dt]:text-muted-foreground">
          <dt>Type</dt>
          <dd>
            {typeLabel(artifact)} · {artifact.mimeType}
          </dd>
          <dt>Size</dt>
          <dd>{formatBytes(artifact.sizeBytes)}</dd>
          <dt>Modified</dt>
          <dd>{timeAgo(artifact.updatedAt, props.nowMs)}</dd>
        </dl>
        <p className="mt-4 text-xs text-muted-foreground">
          T3 does not preview this kind of file. Download it to open it in another app.
        </p>
      </div>
      <Button variant="outline" size="sm" onClick={props.onDownload}>
        <DownloadIcon />
        Download
      </Button>
    </div>
  );
}

interface Conflict {
  readonly text: string;
  readonly currentRevision: string | undefined;
}

/** Live updates refresh `read` under an open draft, so the draft keeps the revision it started from. */
interface Draft {
  readonly text: string;
  readonly baseText: string;
  readonly baseRevision: string;
}

export interface ArtifactDocumentProps {
  readonly artifact: ArtifactSummary;
  readonly read: ArtifactReadResult;
  readonly frameUrl: string | null;
  /** Set while a past commit is on screen, which is read only. */
  readonly viewingRevision: string | null;
  readonly projectName: string;
  /** Archived artifacts read like any other but take no edits until restored. */
  readonly archived: boolean;
  readonly presentedBy: string | null;
  readonly fullWidth: boolean;
  readonly nowMs: number;
  readonly banner: ReactNode;
  /** Saves new text against `expectedRevision`; rejects with `revision_conflict` when it moved. */
  readonly onSave: (text: string, expectedRevision: string) => Promise<void>;
  readonly onReload: () => void;
  readonly onOpenSiteFiles: () => void;
  readonly onDownload: () => void;
}

export function ArtifactDocument(props: ArtifactDocumentProps) {
  const { artifact, read } = props;
  const kind = artifact.kind;
  const stored = textOf(read);
  const current = props.viewingRevision === null && !props.archived;
  const editable = current && isEditableKind(kind) && stored !== null && read.truncated !== true;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<{ text: string; revision: string } | null>(null);
  const text = optimistic?.revision === read.revision ? optimistic.text : stored;

  const save = (next: string, expectedRevision: string) => {
    setSaving(true);
    setFailure(null);
    return props.onSave(next, expectedRevision).then(
      () => {
        setDraft(null);
        setConflict(null);
        setSaving(false);
      },
      (error: unknown) => {
        const refusal = toArtifactRequestError(error);
        setOptimistic(null);
        if (refusal.code === "revision_conflict") {
          setConflict({ text: next, currentRevision: refusal.currentRevision });
        } else {
          setFailure(refusal.message);
        }
        setSaving(false);
      },
    );
  };

  const toggleTask =
    current &&
    kind === "markdown" &&
    text !== null &&
    read.truncated !== true &&
    conflict === null &&
    draft === null
      ? (markerOffset: number, checked: boolean) => {
          const next = setMarkdownTaskChecked(text, markerOffset, checked);
          setOptimistic({ text: next, revision: read.revision });
          void save(next, read.revision);
        }
      : undefined;

  const markdown = kind === "markdown" && text !== null ? splitTitle(text) : null;
  const tall = kind === "site" || kind === "pdf" || kind === "html";
  const folders = folderSegments(artifact.folder);
  const place = [props.projectName, ...folders].join(" / ");
  const eyebrow = props.archived ? `Archived artifact · ${place}` : `Artifact · ${place}`;

  const body = (() => {
    if (draft !== null) {
      return (
        <textarea
          aria-label={`Edit ${artifact.title}`}
          className="min-h-[420px] w-full flex-1 resize-y rounded-xl border border-input bg-background p-4 font-mono text-sm leading-6 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          spellCheck={kind === "markdown" || kind === "text"}
          value={draft.text}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        />
      );
    }
    switch (kind) {
      case "markdown":
        return markdown ? (
          <ChatMarkdown
            text={markdown.body}
            cwd={undefined}
            isStreaming={false}
            className="text-base leading-7"
            onTaskListChange={
              toggleTask
                ? ({ markerOffset, checked }) => toggleTask(markerOffset + markdown.offset, checked)
                : undefined
            }
          />
        ) : null;
      case "html":
      case "site":
        return props.frameUrl ? (
          <ArtifactFrame key={props.frameUrl} src={props.frameUrl} title={artifact.title} />
        ) : null;
      case "image":
        return props.frameUrl ? <ImageView src={props.frameUrl} title={artifact.title} /> : null;
      case "pdf":
        return props.frameUrl ? <PdfView src={props.frameUrl} title={artifact.title} /> : null;
      case "csv":
        return text === null ? null : <CsvView text={text} delimiter={delimiterOf(artifact)} />;
      case "json":
        return text === null ? null : <CodeView text={formatJson(text)} />;
      case "text":
        return text === null ? null : <CodeView text={text} />;
      case "binary":
        return <FileCard artifact={artifact} nowMs={props.nowMs} onDownload={props.onDownload} />;
    }
  })();

  return (
    <div
      className={cn(
        "mx-auto flex w-full flex-col px-5 pt-6 pb-10 sm:px-8",
        tall && "min-h-full",
        measureClass(kind, props.fullWidth),
      )}
    >
      {props.banner}
      {conflict ? (
        <div
          role="alert"
          className="mb-5 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-sm"
        >
          <TriangleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
          <span>This changed while you were editing.</span>
          <span className="flex-1" />
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setConflict(null);
              setDraft(null);
              props.onReload();
            }}
          >
            Reload
          </Button>
          {conflict.currentRevision ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => void save(conflict.text, conflict.currentRevision!)}
            >
              Retry with my version
            </Button>
          ) : null}
        </div>
      ) : null}
      {failure ? (
        <p role="alert" className="mb-5 text-sm text-destructive-foreground">
          {failure}
        </p>
      ) : null}
      <header className="mb-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <p
                  className={cn(
                    "min-w-0 truncate text-3xs font-semibold tracking-widest uppercase",
                    props.archived ? "text-muted-foreground" : "text-primary",
                  )}
                />
              }
            >
              {eyebrow}
            </TooltipTrigger>
            <TooltipPopup>
              {props.archived
                ? `Archived in ${props.projectName}'s artifact library. Restore it to bring it back to the active library.`
                : `Saved in ${props.projectName}'s artifact library, separate from project files.`}
            </TooltipPopup>
          </Tooltip>
          {props.presentedBy ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/8 px-2 py-px text-2xs text-foreground">
              <PresentationIcon aria-hidden className="size-3 text-primary" />
              Shown by {props.presentedBy}
            </span>
          ) : null}
          {isEditedOnDisk(artifact.revision) ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex items-center gap-1 rounded-full border px-2 py-px text-2xs text-muted-foreground" />
                }
              >
                <HardDriveIcon aria-hidden className="size-3" />
                Edited on disk
              </TooltipTrigger>
              <TooltipPopup>
                Files on disk differ from the last saved version in history.
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        <h1 className="mt-1.5 font-serif text-3xl leading-tight font-medium tracking-tight text-balance text-foreground">
          {markdown?.title ?? artifact.title}
        </h1>
        {artifact.description ? (
          <p className="mt-1.5 text-sm text-muted-foreground text-pretty">{artifact.description}</p>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
          <span className="truncate font-mono text-2xs">{artifact.path}</span>
          <span aria-hidden>·</span>
          <span>Updated {timeAgo(artifact.updatedAt, props.nowMs)}</span>
          {kind === "markdown" ? null : (
            <span className="rounded border px-1.5 py-px text-3xs font-medium tracking-wide uppercase">
              {typeLabel(artifact)}
            </span>
          )}
          {kind === "site" && read.siteFiles ? (
            <Button size="micro" variant="outline" onClick={props.onOpenSiteFiles}>
              <FolderCodeIcon />
              Site files ({read.siteFiles.length})
            </Button>
          ) : null}
          {kind === "csv" ? (
            <Button size="micro" variant="outline" onClick={props.onDownload}>
              <DownloadIcon />
              {delimiterOf(artifact) === "\t" ? "Raw TSV" : "Raw CSV"}
            </Button>
          ) : null}
          <span className="flex-1" />
          {editable && draft === null ? (
            <Button
              size="micro"
              variant="outline"
              onClick={() =>
                setDraft({ text: text ?? "", baseText: text ?? "", baseRevision: read.revision })
              }
            >
              <PencilIcon />
              Edit
            </Button>
          ) : null}
          {draft !== null ? (
            <>
              <Button
                size="micro"
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  setDraft(null);
                  setConflict(null);
                  setFailure(null);
                }}
              >
                Cancel
              </Button>
              <Button
                size="micro"
                disabled={saving || draft.text === draft.baseText}
                onClick={() => void save(draft.text, draft.baseRevision)}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </>
          ) : null}
        </div>
        {read.truncated ? (
          <p className="mt-2 text-xs text-muted-foreground">
            Showing the first part of a large file. Download it to see all of it.
          </p>
        ) : null}
      </header>
      {body}
    </div>
  );
}
