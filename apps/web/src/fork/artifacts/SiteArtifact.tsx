/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import { toArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import { formatBytes } from "@t3tools/client-runtime/fork/artifacts-model";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactSiteFileEntry } from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { DownloadIcon, FileCodeIcon, FileIcon, FileImageIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";

/** The sandbox the delivery route also sets, so a site never gets T3's origin. */
export const ARTIFACT_FRAME_SANDBOX = "allow-scripts allow-forms allow-popups allow-downloads";

/** A document from its delivery grant: never `srcdoc`, so it runs in its own opaque origin. */
export function ArtifactFrame(props: {
  readonly src: string;
  readonly title: string;
  readonly className?: string;
}) {
  return (
    <iframe
      sandbox={ARTIFACT_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      title={props.title}
      src={props.src}
      className={cn("min-h-[480px] w-full flex-1 rounded-xl border bg-white", props.className)}
    />
  );
}

/** A file of the site, read from the same grant that serves its page. */
function siteFileUrl(frameUrl: string, relativePath: string): string {
  const encoded = relativePath.split("/").map(encodeURIComponent).join("/");
  return new URL(encoded, frameUrl).toString();
}

const siteFileText = Atom.family((key: string) => {
  const [environmentId, url] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make(
    Effect.tryPromise({
      try: () => forkArtifactsEnvironment.clientFor(environmentId).readGrantedText(url),
      catch: toArtifactRequestError,
    }),
  ).pipe(Atom.setIdleTTL(30_000));
});

const isImage = (file: ArtifactSiteFileEntry) => file.mimeType.startsWith("image/");
const isText = (file: ArtifactSiteFileEntry) =>
  /^text\/|json|javascript|xml|svg/.test(file.mimeType);

function SiteFileView(props: {
  readonly environmentId: EnvironmentId;
  readonly file: ArtifactSiteFileEntry;
  readonly url: string;
}) {
  if (isImage(props.file)) {
    return (
      <img
        alt={props.file.relativePath}
        className="m-4 max-w-[calc(100%-2rem)] rounded-lg border bg-white"
        src={props.url}
      />
    );
  }
  if (!isText(props.file)) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {props.file.mimeType} · {formatBytes(props.file.sizeBytes)}. Download the site to open it.
      </p>
    );
  }
  return <SiteFileText environmentId={props.environmentId} url={props.url} />;
}

function SiteFileText(props: { readonly environmentId: EnvironmentId; readonly url: string }) {
  const text = useAtomValue(siteFileText(JSON.stringify([props.environmentId, props.url])));
  if (AsyncResult.isFailure(text)) {
    return <p className="p-4 text-sm text-muted-foreground">This file could not be read.</p>;
  }
  if (!AsyncResult.isSuccess(text)) {
    return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  }
  return (
    <pre className="p-4 font-mono text-xs leading-5 whitespace-pre-wrap text-foreground/90">
      {text.value}
    </pre>
  );
}

function FileTypeIcon(props: { readonly file: ArtifactSiteFileEntry }) {
  const Icon = isImage(props.file) ? FileImageIcon : isText(props.file) ? FileCodeIcon : FileIcon;
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

/** Every file of a site, read only; editing a site goes through its agent or a new upload. */
export function SiteFilesPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly root: string;
  readonly files: readonly ArtifactSiteFileEntry[];
  readonly frameUrl: string;
  readonly onDownloadZip: () => void;
  readonly onClose: () => void;
}) {
  const [path, setPath] = useState(
    props.files.find((file) => file.relativePath === "index.html")?.relativePath ??
      props.files[0]?.relativePath ??
      "",
  );
  const file = props.files.find((candidate) => candidate.relativePath === path) ?? props.files[0];
  return (
    <aside
      aria-label="Site files"
      className="absolute inset-y-0 end-0 z-10 flex w-[min(480px,100%)] flex-col border-s bg-popover shadow-2xl"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b ps-4 pe-2">
        <span className="shrink-0 text-sm font-medium">Site files ({props.files.length})</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {props.root}/ · read only
        </span>
        <span className="flex-1" />
        <Button size="xs" variant="ghost-muted" onClick={props.onDownloadZip}>
          <DownloadIcon />
          .zip
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label="Close site files"
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </header>
      <div
        className="flex max-h-[40%] shrink-0 flex-col overflow-y-auto border-b p-1.5"
        role="tablist"
        aria-label="Files"
      >
        {props.files.map((candidate) => {
          const selected = candidate.relativePath === file?.relativePath;
          return (
            <button
              key={candidate.relativePath}
              type="button"
              role="tab"
              aria-selected={selected}
              className={cn(
                "flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selected && "bg-accent font-medium",
              )}
              onClick={() => setPath(candidate.relativePath)}
            >
              <FileTypeIcon file={candidate} />
              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                {candidate.relativePath}
              </span>
              <span className="text-2xs font-normal text-muted-foreground tabular-nums">
                {formatBytes(candidate.sizeBytes)}
              </span>
            </button>
          );
        })}
      </div>
      {file ? (
        <div
          role="tabpanel"
          aria-label={file.relativePath}
          className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both"
        >
          <SiteFileView
            key={file.relativePath}
            environmentId={props.environmentId}
            file={file}
            url={siteFileUrl(props.frameUrl, file.relativePath)}
          />
        </div>
      ) : null}
    </aside>
  );
}
