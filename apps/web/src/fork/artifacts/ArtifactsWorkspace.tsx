/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  EllipsisIcon,
  FlaskConicalIcon,
  FolderCodeIcon,
  HistoryIcon,
  Link2Icon,
  LinkIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelLeftIcon,
  PaperclipIcon,
  PencilIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { DialogPopup } from "~/components/ui/dialog";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "~/components/ui/popover";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { ArtifactDocument, downloadArtifact } from "./ArtifactDocument";
import { DeleteDialog, NewArtifactDialog, RenameDialog } from "./ArtifactDialogs";
import { ArtifactsNav, type ProjectView } from "./ArtifactsNav";
import {
  addArtifact,
  attachArtifact,
  attachedThreads,
  closeArtifacts,
  deleteArtifact,
  detachArtifact,
  rememberSelection,
  renameArtifact,
  resetSampleData,
  restoreVersion,
  setArtifactTaskChecked,
  useArtifactsStore,
  type ArtifactsData,
  type ArtifactsTarget,
} from "./artifactsStore";
import {
  ancestorPaths,
  buildFolderTree,
  byRecent,
  currentContent,
  downloadFileName,
  folderLabel,
  matchesQuery,
  timeAgo,
  treeOrder,
  type Artifact,
} from "./model";
import { resetSampleChat } from "./sampleChatStore";
import { SiteFilesPanel } from "./SiteArtifact";

const EMPTY_LIBRARY: readonly Artifact[] = [];
const IGNORE_ARROWS =
  "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role=menu], [role=slider], [role=tablist], [data-slot=toggle-group]";

function initialSelection(data: ArtifactsData, target: ArtifactsTarget): Artifact | null {
  const library = data.libraries[target.project.key] ?? [];
  const asked = library.find((artifact) => artifact.id === target.artifactId);
  if (asked) return asked;
  const remembered = data.selection[target.project.key];
  const ids =
    target.tab === "thread" && target.thread
      ? (data.attachments[target.thread.key] ?? [])
      : byRecent(library).map((artifact) => artifact.id);
  const id = remembered && ids.includes(remembered) ? remembered : ids[0];
  return library.find((artifact) => artifact.id === id) ?? null;
}

function notify(title: string, description?: string) {
  toastManager.add({ type: "success", title, description });
}

function IconButton({
  label,
  ...props
}: { readonly label: string } & ComponentProps<typeof Button>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button size="icon-xs" variant="ghost-muted" aria-label={label} {...props} />}
      />
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function BarSeparator(props: { readonly className?: string }) {
  return <span aria-hidden className={cn("mx-1 h-4 w-px shrink-0 bg-border", props.className)} />;
}

function SamplePreviewPopover() {
  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="xs" variant="outline" className="ms-1" aria-label="Sample preview" />}
      >
        <FlaskConicalIcon />
        <span className="hidden lg:inline">Sample preview</span>
      </PopoverTrigger>
      <PopoverPopup width="md" align="start">
        <PopoverTitle>Sample preview</PopoverTitle>
        <p className="mt-1.5 text-sm text-muted-foreground">
          This early version runs on sample data kept in memory. Nothing here writes real files,
          makes Git commits, or changes your projects.
        </p>
        <p className="mt-3 text-sm font-medium">Simulated for now</p>
        <ul className="mt-1 list-disc ps-5 text-sm text-muted-foreground">
          <li>Saving across reloads</li>
          <li>Version history and restore</li>
          <li>New notes and uploads</li>
          <li>Rename and move</li>
          <li>Copied links</li>
        </ul>
        <PopoverClose
          render={<Button size="sm" variant="outline" className="mt-4" />}
          onClick={() => {
            resetSampleData();
            resetSampleChat();
            notify("Sample data reset");
          }}
        >
          Reset sample data
        </PopoverClose>
      </PopoverPopup>
    </Popover>
  );
}

function HistoryPopover(props: {
  readonly artifact: Artifact;
  readonly viewingId: string | null;
  readonly nowMs: number;
  readonly onView: (versionId: string | null) => void;
}) {
  const count = props.artifact.versions.length;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button size="xs" variant="ghost-muted" aria-label={`History, ${count} versions`} />
        }
      >
        <HistoryIcon />
        <span className="hidden xl:inline">History</span>
        <span className="tabular-nums">{count}</span>
      </PopoverTrigger>
      <PopoverPopup width="md" align="end" padding="compact">
        <PopoverTitle>Version history</PopoverTitle>
        <ol className="flex flex-col">
          {props.artifact.versions.map((version, index) => {
            const current = index === 0;
            const shown = current ? props.viewingId === null : props.viewingId === version.id;
            return (
              <li key={version.id}>
                <PopoverClose
                  render={
                    <button
                      type="button"
                      className={cn(
                        "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        shown && "bg-accent",
                      )}
                    />
                  }
                  onClick={() => props.onView(current ? null : version.id)}
                >
                  <span className="text-sm font-medium">
                    Version {count - index}
                    {current ? " · Current" : ""}
                  </span>
                  <span className="text-sm">{version.summary}</span>
                  <span className="text-2xs text-muted-foreground">
                    {version.author} · {timeAgo(version.at, props.nowMs)}
                  </span>
                </PopoverClose>
              </li>
            );
          })}
        </ol>
        <p className="mt-1 border-t px-1 pt-2 text-2xs text-muted-foreground">
          Sample history. Real versions will come from saved changes.
        </p>
      </PopoverPopup>
    </Popover>
  );
}

export default function ArtifactsWorkspace({ target }: { readonly target: ArtifactsTarget }) {
  const { project, thread } = target;
  const library = useArtifactsStore((state) => state.libraries[project.key]) ?? EMPTY_LIBRARY;
  const attachments = useArtifactsStore((state) => state.attachments);
  const threads = useArtifactsStore((state) => state.threads);
  const narrow = useMediaQuery("(max-width: 719px)");
  const [nowMs] = useState(Date.now);
  const [initial] = useState(() => initialSelection(useArtifactsStore.getState(), target));
  const [tab, setTab] = useState(target.tab);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ProjectView>("folders");
  const [navOpen, setNavOpen] = useState(!narrow);
  const [fullWidth, setFullWidth] = useState(false);
  const [selectedId, setSelectedId] = useState(initial?.id ?? null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(initial ? ancestorPaths(initial.folder) : []),
  );
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [siteFilesOpen, setSiteFilesOpen] = useState(false);
  const [dialog, setDialog] = useState<"rename" | "delete" | "new" | null>(null);
  const stageRef = useRef<HTMLElement>(null);

  const threadIds = thread ? (attachments[thread.key] ?? []) : [];
  const threadArtifacts = threadIds.flatMap((id) => library.filter((a) => a.id === id));
  const filtered = (tab === "thread" ? threadArtifacts : library).filter((artifact) =>
    matchesQuery(artifact, query),
  );
  const tree = tab === "project" && view === "folders" ? buildFolderTree(filtered) : null;
  const order = tree ? treeOrder(tree) : tab === "project" ? byRecent(filtered) : filtered;
  const selected = library.find((a) => a.id === selectedId) ?? order[0] ?? library[0] ?? null;
  const position = selected ? order.findIndex((artifact) => artifact.id === selected.id) : -1;
  const version = selected?.versions.find((v) => v.id === viewingId) ?? selected?.versions[0];
  const content = selected ? currentContent(selected) : null;
  const attachedTo = selected
    ? attachedThreads({ attachments, threads }, project.key, selected.id)
    : [];
  const attachedHere = selected !== null && threadIds.includes(selected.id);
  const folders = Array.from(new Set(library.map((artifact) => folderLabel(artifact.folder))));

  const select = (artifact: Artifact) => {
    setSelectedId(artifact.id);
    setViewingId(null);
    setSiteFilesOpen(false);
    setExpanded((current) => {
      const missing = ancestorPaths(artifact.folder).filter((path) => !current.has(path));
      return missing.length ? new Set([...current, ...missing]) : current;
    });
    rememberSelection(project.key, artifact.id);
    if (narrow) setNavOpen(false);
  };

  const step = (delta: 1 | -1) => {
    if (order.length === 0) return;
    const next = position < 0 ? 0 : (position + delta + order.length) % order.length;
    select(order[next]!);
  };

  const detach = (artifact: Artifact) => {
    if (!thread) return;
    const index = detachArtifact(thread.key, artifact.id);
    toastManager.add({
      type: "success",
      title: `Detached from ${thread.title}`,
      description: `${artifact.title} is still in ${project.name}.`,
      actionProps: {
        children: "Undo",
        onClick: () => attachArtifact(thread.key, artifact.id, index),
      },
    });
  };

  const remove = (artifact: Artifact) => {
    const next = order[position + 1] ?? order[position - 1] ?? library.find((a) => a !== artifact);
    deleteArtifact(project.key, artifact.id);
    setDialog(null);
    if (next && next !== artifact) select(next);
    notify(`Deleted ${artifact.title}`, `Removed from ${project.name}. Sample preview only.`);
  };

  const copyLink = (artifact: Artifact, kind: "viewer" | "direct") => {
    const viewer = `${window.location.origin}/artifacts/${encodeURIComponent(project.key)}/${artifact.id}`;
    const link =
      kind === "viewer"
        ? viewer
        : `${viewer}/raw/${encodeURIComponent(downloadFileName(artifact))}`;
    void writeTextToClipboard(link).then(
      () => notify(`${kind === "viewer" ? "Viewer" : "Direct"} link copied (sample preview)`, link),
      () => toastManager.add({ type: "error", title: "Could not copy the link" }),
    );
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const element = event.target as HTMLElement;
    // Nested dialogs and popups bubble here through React's tree; they keep their own arrows.
    if (element.closest('[data-slot="dialog-popup"]') !== event.currentTarget) return;
    if (element.closest(IGNORE_ARROWS)) return;
    event.preventDefault();
    step(event.key === "ArrowRight" ? 1 : -1);
  };

  let banner: ReactNode = null;
  if (selected && version && version !== selected.versions[0]) {
    const number = selected.versions.length - selected.versions.indexOf(version);
    banner = (
      <div
        role="status"
        className="mb-5 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-sm"
      >
        <HistoryIcon aria-hidden className="size-4 text-warning-foreground" />
        <span>
          Viewing version {number} from {timeAgo(version.at, nowMs)} (sample)
        </span>
        <span className="flex-1" />
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            restoreVersion(project.key, selected.id, version.id);
            setViewingId(null);
            notify(`Restored version ${number} (sample)`, "Saved as the newest version.");
          }}
        >
          Restore this version
        </Button>
        <Button size="xs" variant="ghost" onClick={() => setViewingId(null)}>
          Back to current
        </Button>
      </div>
    );
  }

  return (
    <DialogPopup
      showCloseButton={false}
      bottomStickOnMobile={false}
      initialFocus={stageRef}
      onKeyDown={handleKeyDown}
      aria-label="Artifacts"
      className={cn(
        "max-w-full overflow-hidden",
        fullWidth
          ? "h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)]"
          : "h-[min(90dvh,860px)] w-[min(94vw,1240px)]",
      )}
    >
      <div className="flex h-full min-h-0 flex-col bg-background/70">
        <div className="flex h-12 shrink-0 items-center gap-1 border-b ps-2 pe-2">
          <IconButton
            label={navOpen ? "Hide library" : "Show library"}
            aria-pressed={navOpen}
            onClick={() => setNavOpen((open) => !open)}
          >
            <PanelLeftIcon />
          </IconButton>
          <h2 className="ms-1 shrink-0 text-sm font-semibold">Artifacts</h2>
          <span className="hidden min-w-0 truncate text-xs text-muted-foreground md:block">
            {[project.name, ...(selected?.folder ?? [])].join(" / ")}
          </span>
          <SamplePreviewPopover />
          <span className="min-w-2 flex-1" />
          {thread && selected ? (
            attachedHere ? (
              <span className="flex shrink-0 items-center gap-0.5">
                <span className="hidden items-center gap-1 px-1.5 text-xs text-muted-foreground sm:flex">
                  <CheckIcon aria-hidden className="size-3.5 text-success" />
                  Attached
                </span>
                <Button size="xs" variant="ghost-muted" onClick={() => detach(selected)}>
                  Detach
                </Button>
              </span>
            ) : (
              <Button
                size="xs"
                variant="outline"
                className="min-w-0 shrink"
                onClick={() => {
                  attachArtifact(thread.key, selected.id);
                  notify(`Attached to ${thread.title}`, selected.title);
                }}
              >
                <PaperclipIcon />
                <span className="max-w-44 truncate">
                  Attach<span className="max-sm:hidden"> to {thread.title}</span>
                </span>
              </Button>
            )
          ) : null}
          {selected ? (
            <HistoryPopover
              artifact={selected}
              viewingId={viewingId}
              nowMs={nowMs}
              onView={setViewingId}
            />
          ) : null}
          {selected && content ? (
            <Menu>
              <MenuTrigger
                render={<Button size="icon-xs" variant="ghost-muted" aria-label="More actions" />}
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {content.kind === "site" ? (
                  <MenuItem onClick={() => setSiteFilesOpen(true)}>
                    <FolderCodeIcon />
                    Inspect site files ({content.files.length})
                  </MenuItem>
                ) : null}
                <MenuItem onClick={() => setDialog("rename")}>
                  <PencilIcon />
                  Rename or move
                  <MenuItemDetail>sample</MenuItemDetail>
                </MenuItem>
                <MenuItem onClick={() => void downloadArtifact(selected)}>
                  <DownloadIcon />
                  Download
                </MenuItem>
                <MenuItem onClick={() => copyLink(selected, "viewer")}>
                  <Link2Icon />
                  Copy viewer link
                  <MenuItemDetail>sample</MenuItemDetail>
                </MenuItem>
                <MenuItem onClick={() => copyLink(selected, "direct")}>
                  <LinkIcon />
                  Copy direct link
                  <MenuItemDetail>sample</MenuItemDetail>
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={() => setDialog("delete")}>
                  <Trash2Icon />
                  Delete from project…
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
          <BarSeparator className="max-sm:hidden" />
          <IconButton
            label="Previous artifact"
            className="max-sm:hidden"
            disabled={!order.length}
            onClick={() => step(-1)}
          >
            <ChevronLeftIcon />
          </IconButton>
          <span
            className="min-w-9 text-center text-2xs text-muted-foreground tabular-nums max-sm:hidden"
            aria-label="Position in list"
          >
            {position >= 0 ? position + 1 : "–"} / {order.length}
          </span>
          <IconButton
            label="Next artifact"
            className="max-sm:hidden"
            disabled={!order.length}
            onClick={() => step(1)}
          >
            <ChevronRightIcon />
          </IconButton>
          <IconButton
            label={fullWidth ? "Exit full width" : "Full width"}
            aria-pressed={fullWidth}
            className="max-md:hidden"
            onClick={() => setFullWidth((full) => !full)}
          >
            {fullWidth ? <Minimize2Icon /> : <Maximize2Icon />}
          </IconButton>
          <BarSeparator className="max-sm:hidden" />
          <Button
            size="xs"
            variant="ghost"
            className="min-w-0 shrink max-sm:shrink-0"
            aria-label={thread ? `Back to ${thread.title}` : "Close"}
            onClick={closeArtifacts}
          >
            <span className="max-w-44 truncate max-sm:hidden">
              {thread ? `Back to ${thread.title}` : "Close"}
            </span>
            <XIcon />
          </Button>
        </div>
        <div className="relative flex min-h-0 flex-1">
          {navOpen ? (
            <ArtifactsNav
              className={
                narrow ? "absolute inset-y-0 start-0 z-20 bg-popover shadow-xl" : undefined
              }
              tab={tab}
              onTab={(next) => {
                setTab(next);
                setQuery("");
              }}
              threadTitle={thread?.title ?? null}
              threadCount={threadArtifacts.length}
              projectCount={library.length}
              query={query}
              onQuery={setQuery}
              view={view}
              onView={setView}
              tree={tree}
              order={order}
              selectedId={selected?.id ?? null}
              onSelect={select}
              expanded={expanded}
              onToggleFolder={(path) =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (!next.delete(path)) next.add(path);
                  return next;
                })
              }
              onDetach={detach}
              onNew={() => setDialog("new")}
            />
          ) : null}
          <div className="relative min-w-0 flex-1">
            <main
              key={selected?.id ?? "empty"}
              ref={stageRef}
              tabIndex={-1}
              aria-label={selected?.title ?? "Artifacts"}
              className="h-full overflow-y-auto bg-background outline-none scrollbar-gutter-both"
            >
              {selected && version ? (
                <ArtifactDocument
                  artifact={selected}
                  version={version}
                  eyebrow={selected.folder.at(-1) ?? project.name}
                  presentedBy={selected.id === target.artifactId ? target.presentedBy : null}
                  attachedTo={attachedTo}
                  activeThreadKey={thread?.key ?? null}
                  fullWidth={fullWidth}
                  nowMs={nowMs}
                  banner={banner}
                  onToggleTask={(markerOffset, checked) =>
                    setArtifactTaskChecked(project.key, selected.id, markerOffset, checked)
                  }
                  onOpenSiteFiles={() => setSiteFilesOpen(true)}
                />
              ) : (
                <div className="grid h-full place-items-center p-8 text-center">
                  <div>
                    <p className="font-serif text-2xl">Nothing here yet</p>
                    <p className="mt-2 text-sm text-muted-foreground">
                      Things you make with your agents in {project.name} will collect here.
                    </p>
                    <Button className="mt-4" variant="outline" onClick={() => setDialog("new")}>
                      New or upload
                    </Button>
                  </div>
                </div>
              )}
            </main>
            {siteFilesOpen && content?.kind === "site" ? (
              <SiteFilesPanel
                root={content.root}
                files={content.files}
                onClose={() => setSiteFilesOpen(false)}
              />
            ) : null}
          </div>
        </div>
      </div>
      {dialog === "rename" && selected ? (
        <RenameDialog
          artifact={selected}
          folders={folders}
          onClose={() => setDialog(null)}
          onSave={(change) => {
            renameArtifact(project.key, selected.id, change);
            setExpanded((current) => new Set([...current, ...ancestorPaths(change.folder)]));
            setDialog(null);
            notify("Saved (sample preview)", "Threads that attached it still have it.");
          }}
        />
      ) : null}
      {dialog === "delete" && selected ? (
        <DeleteDialog
          artifact={selected}
          projectName={project.name}
          detachFrom={attachedHere ? thread : null}
          attachedTo={attachedTo}
          onClose={() => setDialog(null)}
          onDetach={() => {
            setDialog(null);
            detach(selected);
          }}
          onDelete={() => remove(selected)}
        />
      ) : null}
      {dialog === "new" ? (
        <NewArtifactDialog
          folders={folders}
          defaultFolder={selected ? folderLabel(selected.folder) : ""}
          thread={thread}
          onClose={() => setDialog(null)}
          onCreate={(artifact, attach) => {
            addArtifact(project.key, artifact, attach && thread ? thread.key : null);
            setDialog(null);
            select(artifact);
            notify(`Added ${artifact.title} (sample preview)`);
          }}
        />
      ) : null}
    </DialogPopup>
  );
}
