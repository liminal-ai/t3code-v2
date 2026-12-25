/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { FileCodeIcon, FileImageIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import {
  SITE_HEIGHT_MESSAGE,
  SITE_THEME_MESSAGE,
  siteDocument,
  type SiteFile,
  type SiteTheme,
} from "./model";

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
const MAX_FRAME_HEIGHT = 20_000;

let lastTheme: { readonly key: string; readonly theme: SiteTheme } | null = null;

// T3 themes by the root's class, inline variables and theme id, not only by the system scheme.
function readSiteTheme(): SiteTheme {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const theme: SiteTheme = {
    scheme: root.classList.contains("dark") ? "dark" : "light",
    tokens: Object.fromEntries(
      SITE_TOKENS.map((name) => [name, style.getPropertyValue(`--${name}`).trim()]),
    ),
  };
  const key = JSON.stringify(theme);
  if (lastTheme?.key !== key) lastTheme = { key, theme };
  return lastTheme.theme;
}

function subscribeTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme-id"],
  });
  return () => observer.disconnect();
}

function sendTheme(frame: HTMLIFrameElement | null, theme: SiteTheme): void {
  // The sandboxed page has an opaque origin, which no target origin can name.
  frame?.contentWindow?.postMessage({ type: SITE_THEME_MESSAGE, theme }, "*");
}

export function SiteFrame(props: { readonly title: string; readonly files: readonly SiteFile[] }) {
  const theme = useSyncExternalStore(subscribeTheme, readSiteTheme);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The page keeps the theme it loaded with; later changes reach it as messages, without a reload.
  const [loadTheme] = useState(theme);
  const [height, setHeight] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends T3's new theme into the running site, which cannot read the parent page
  useEffect(() => sendTheme(frameRef.current, theme), [theme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the height the running site reports, so the frame fits its page
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (event.source !== frameRef.current?.contentWindow) return;
      if (typeof data !== "object" || data === null) return;
      const message = data as { readonly type?: unknown; readonly height?: unknown };
      if (message.type !== SITE_HEIGHT_MESSAGE || typeof message.height !== "number") return;
      setHeight(Math.min(message.height, MAX_FRAME_HEIGHT));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <iframe
      ref={frameRef}
      sandbox="allow-scripts allow-forms"
      title={props.title}
      srcDoc={siteDocument(props.files, loadTheme)}
      onLoad={(event) => sendTheme(event.currentTarget, theme)}
      style={height === null ? undefined : { height }}
      className="min-h-[540px] w-full grow rounded-xl border bg-background"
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
