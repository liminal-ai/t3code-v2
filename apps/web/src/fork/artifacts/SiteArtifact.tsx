/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { FileCodeIcon, FileImageIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { siteDocument, type SiteFile, type SiteTheme } from "./model";

const SITE_TOKENS = [
  "background",
  "foreground",
  "card",
  "muted",
  "muted-foreground",
  "accent",
  "border",
  "primary",
  "primary-foreground",
  "font-sans",
];

function readSiteTheme(scheme: SiteTheme["scheme"]): SiteTheme {
  const style = getComputedStyle(document.documentElement);
  return {
    scheme,
    tokens: Object.fromEntries(
      SITE_TOKENS.map((name) => [name, style.getPropertyValue(`--${name}`).trim()]),
    ),
  };
}

export function SiteFrame(props: { readonly title: string; readonly files: readonly SiteFile[] }) {
  const { resolvedTheme } = useTheme();
  return (
    <iframe
      sandbox="allow-scripts allow-forms"
      title={props.title}
      srcDoc={siteDocument(props.files, readSiteTheme(resolvedTheme))}
      className="min-h-[560px] w-full flex-1 rounded-xl border bg-background"
    />
  );
}

function byteSize(text: string): string {
  const size = new Blob([text]).size;
  return size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KB`;
}

export function SiteFilesPanel(props: {
  readonly root: string;
  readonly files: readonly SiteFile[];
  readonly onClose: () => void;
}) {
  const [path, setPath] = useState(props.files[0]?.path ?? "");
  const file = props.files.find((candidate) => candidate.path === path) ?? props.files[0];
  return (
    <aside
      aria-label="Site files"
      className="absolute inset-y-0 end-0 z-10 flex w-[min(480px,100%)] flex-col border-s bg-popover shadow-2xl"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b ps-4 pe-2">
        <span className="text-sm font-medium">Site files ({props.files.length})</span>
        <span className="truncate text-xs text-muted-foreground">{props.root}/ · read only</span>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="ms-auto"
          aria-label="Close site files"
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </header>
      <div className="flex shrink-0 flex-col border-b p-1.5" role="tablist" aria-label="Files">
        {props.files.map((candidate) => {
          const Icon = candidate.path.endsWith(".svg") ? FileImageIcon : FileCodeIcon;
          const selected = candidate.path === file?.path;
          return (
            <button
              key={candidate.path}
              type="button"
              role="tab"
              aria-selected={selected}
              className={cn(
                "flex h-7 items-center gap-2 rounded-md px-2 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selected && "bg-accent font-medium",
              )}
              onClick={() => setPath(candidate.path)}
            >
              <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{candidate.path}</span>
              <span className="text-2xs font-normal text-muted-foreground tabular-nums">
                {byteSize(candidate.text)}
              </span>
            </button>
          );
        })}
      </div>
      {file ? (
        <div role="tabpanel" aria-label={file.path} className="min-h-0 flex-1 overflow-auto">
          {file.path.endsWith(".svg") ? (
            <img
              alt={file.path}
              className="m-4 max-w-[calc(100%-2rem)] rounded-lg border"
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(file.text)}`}
            />
          ) : null}
          <pre className="p-4 font-mono text-xs leading-5 whitespace-pre-wrap text-foreground/90">
            {file.text}
          </pre>
        </div>
      ) : null}
    </aside>
  );
}
