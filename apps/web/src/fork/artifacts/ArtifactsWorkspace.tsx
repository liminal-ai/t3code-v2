/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { toArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import { findArtifactByKey } from "@t3tools/client-runtime/fork/artifacts-links";
import {
  ancestorPaths,
  buildFolderTree,
  byArchivedRecent,
  byRecent,
  isArchived,
  isEditedOnDisk,
  matchesQuery,
  PATH_KEY_PREFIX,
  timeAgo,
  treeOrder,
} from "@t3tools/client-runtime/fork/artifacts-model";
import type {
  ArtifactActor,
  ArtifactHistoryEntry,
  ArtifactSummary,
} from "@t3tools/contracts/fork/artifacts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudIcon,
  DownloadIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FolderCodeIcon,
  HistoryIcon,
  LibraryBigIcon,
  Link2Icon,
  Maximize2Icon,
  Minimize2Icon,
  PanelLeftIcon,
  PencilIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { Button } from "~/components/ui/button";
import { DialogPopup } from "~/components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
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
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";
import { downloadArtifact } from "./artifactActions";
import { ArtifactDocument } from "./ArtifactDocument";
import {
  DeleteDialog,
  DetailsDialog,
  GithubBackupDialog,
  NewArtifactDialog,
  RestoreConflictDialog,
  type ArtifactDetailsChange,
  type GithubBackupActions,
  type NewArtifactRequest,
} from "./ArtifactDialogs";
import { ArtifactsHomeContext } from "./ArtifactsHome";
import { ArtifactsNav, type LibrarySection, type LibraryView } from "./ArtifactsNav";
import {
  closeArtifacts,
  initialLibraryOpen,
  projectScope,
  rememberSelection,
  useArtifactsStore,
  type ArtifactsTarget,
} from "./artifactsStore";
import {
  captureReadingPosition,
  restoreReadingPosition,
  type ReadingAnchor,
} from "./readingPosition";
import { SiteFilesPanel } from "./SiteArtifact";

/** Why a read failed, in words safe to show: a storage error's message can name server paths. */
function readErrorDetail(cause: Cause.Cause<unknown>): string {
  const error = toArtifactRequestError(Cause.squash(cause));
  return error.code === "storage_error"
    ? "The artifact files could not be read on this server."
    : error.message;
}

const EMPTY_LIBRARY: readonly ArtifactSummary[] = [];
const IGNORE_ARROWS =
  "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role=menu], [role=slider], [role=tablist], [data-slot=toggle-group]";

type DialogName = "details" | "delete" | "new" | "github";

function notify(title: string, description?: string) {
  toastManager.add({ type: "success", title, description });
}

function notifyFailure(title: string, error: unknown) {
  toastManager.add({ type: "error", title, description: toArtifactRequestError(error).message });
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

const HISTORY_ROW =
  "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function HistoryRow(props: {
  readonly shown: boolean;
  readonly onClick: () => void;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <li>
      <PopoverClose
        render={<button type="button" className={cn(HISTORY_ROW, props.shown && "bg-accent")} />}
        onClick={props.onClick}
      >
        <span className="text-sm font-medium">{props.title}</span>
        <span className="text-2xs text-muted-foreground">{props.children}</span>
      </PopoverClose>
    </li>
  );
}

function HistoryList(props: {
  readonly target: ArtifactsTarget;
  readonly artifactKey: string;
  /** The files on disk differ from the newest commit, so that commit is not what is shown. */
  readonly editedOnDisk: boolean;
  readonly viewingRevision: string | null;
  readonly nowMs: number;
  readonly onView: (entry: ArtifactHistoryEntry | null) => void;
}) {
  const result = useAtomValue(
    forkArtifactsEnvironment.history(
      props.target.environmentId,
      props.target.projectId,
      props.artifactKey,
    ),
  );
  if (AsyncResult.isFailure(result)) {
    return <p className="px-2 py-1.5 text-sm text-muted-foreground">History is unavailable.</p>;
  }
  if (!AsyncResult.isSuccess(result)) {
    return <p className="px-2 py-1.5 text-sm text-muted-foreground">Loading…</p>;
  }
  const entries = result.value;
  if (entries.length === 0 && !props.editedOnDisk) {
    return <p className="px-2 py-1.5 text-sm text-muted-foreground">No saved versions yet.</p>;
  }
  return (
    <ol className="flex max-h-96 flex-col overflow-y-auto">
      {props.editedOnDisk ? (
        <HistoryRow
          shown={props.viewingRevision === null}
          onClick={() => props.onView(null)}
          title="Edited on disk · Current"
        >
          Uncommitted changes on disk
        </HistoryRow>
      ) : null}
      {entries.map((entry, index) => {
        const current = index === 0 && !props.editedOnDisk;
        return (
          <HistoryRow
            key={entry.sha}
            shown={current ? props.viewingRevision === null : props.viewingRevision === entry.sha}
            onClick={() => props.onView(current ? null : entry)}
            title={current ? `${entry.message} · Current` : entry.message}
          >
            {entry.authorName} · {timeAgo(entry.authoredAt, props.nowMs)} ·{" "}
            <span className="font-mono">{entry.shortSha}</span>
          </HistoryRow>
        );
      })}
    </ol>
  );
}

function SelectedArtifact(props: {
  readonly target: ArtifactsTarget;
  readonly artifact: ArtifactSummary;
  readonly viewing: ArtifactHistoryEntry | null;
  readonly presentedBy: string | null;
  readonly fullWidth: boolean;
  readonly nowMs: number;
  readonly siteFilesOpen: boolean;
  readonly onSiteFiles: (open: boolean) => void;
  readonly onSave: (text: string, expectedRevision: string) => Promise<void>;
  readonly onRestore: (entry: ArtifactHistoryEntry) => void;
  readonly onUnarchive: () => void;
  readonly onBackToCurrent: () => void;
  readonly onReload: () => void;
  readonly onDownload: () => void;
}) {
  const { target, artifact, viewing } = props;
  const result = useAtomValue(
    forkArtifactsEnvironment.view(
      target.environmentId,
      target.projectId,
      artifact.key,
      viewing?.sha ?? null,
    ),
  );
  const value = Option.getOrNull(AsyncResult.value(result));
  if (value === null && AsyncResult.isFailure(result) && !result.waiting) {
    return (
      <div className="grid h-full place-items-center p-8 text-center">
        <div>
          <p className="font-serif text-2xl">This artifact could not be opened</p>
          <p className="mt-2 text-sm text-muted-foreground">{readErrorDetail(result.cause)}</p>
          <Button className="mt-4" variant="outline" onClick={props.onReload}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  if (value === null) {
    return (
      <p className="p-8 text-sm text-muted-foreground" role="status">
        Opening {artifact.title}…
      </p>
    );
  }
  const { read, frameUrl } = value;
  const archived = isArchived(artifact);
  const banner: ReactNode = viewing ? (
    <div
      role="status"
      className="mb-5 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-sm"
    >
      <HistoryIcon aria-hidden className="size-4 text-warning-foreground" />
      <span>
        Viewing <span className="font-mono">{viewing.shortSha}</span> from{" "}
        {timeAgo(viewing.authoredAt, props.nowMs)}
      </span>
      <span className="flex-1" />
      {archived ? null : (
        <Button size="xs" variant="outline" onClick={() => props.onRestore(viewing)}>
          Restore this version
        </Button>
      )}
      <Button size="xs" variant="ghost" onClick={props.onBackToCurrent}>
        {archived ? "Back to archived version" : "Back to current"}
      </Button>
    </div>
  ) : artifact.archivedAt === undefined ? null : (
    <div
      role="status"
      className="mb-5 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/50 px-3 py-2 text-sm"
    >
      <ArchiveIcon aria-hidden className="size-4 text-muted-foreground" />
      <span>Archived {timeAgo(artifact.archivedAt, props.nowMs)} · Read only</span>
      <span className="flex-1" />
      <Button size="xs" variant="outline" onClick={props.onUnarchive}>
        <ArchiveRestoreIcon />
        Restore
      </Button>
    </div>
  );
  return (
    <>
      <ArtifactDocument
        artifact={viewing ? read.artifact : artifact}
        read={read}
        frameUrl={frameUrl}
        viewingRevision={viewing?.sha ?? null}
        projectName={target.projectName}
        archived={archived}
        presentedBy={props.presentedBy}
        fullWidth={props.fullWidth}
        nowMs={props.nowMs}
        banner={banner}
        onSave={props.onSave}
        onReload={props.onReload}
        onOpenSiteFiles={() => props.onSiteFiles(true)}
        onDownload={props.onDownload}
      />
      {props.siteFilesOpen && read.siteFiles && frameUrl ? (
        <SiteFilesPanel
          environmentId={target.environmentId}
          root={artifact.path}
          files={read.siteFiles}
          frameUrl={frameUrl}
          onDownloadZip={props.onDownload}
          onClose={() => props.onSiteFiles(false)}
        />
      ) : null}
    </>
  );
}

function ReadFailure(props: {
  readonly title: string;
  readonly cause: Cause.Cause<unknown>;
  readonly onRetry: () => void;
}) {
  return (
    <div className="grid h-full place-items-center p-8 text-center">
      <div>
        <p className="font-serif text-2xl">{props.title}</p>
        <p className="mt-2 text-sm text-muted-foreground">{readErrorDetail(props.cause)}</p>
        <Button className="mt-4" variant="outline" onClick={props.onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}

export default function ArtifactsWorkspace({ target }: { readonly target: ArtifactsTarget }) {
  const registry = useContext(RegistryContext);
  const client = forkArtifactsEnvironment.clientFor(target.environmentId);
  const scope = projectScope(target.environmentId, target.projectId);
  const library = useAtomValue(
    forkArtifactsEnvironment.library(target.environmentId, target.projectId),
  );
  const listed = Option.getOrNull(AsyncResult.value(library));
  const items = listed?.items ?? EMPTY_LIBRARY;
  // A failure being read again is still loading; only a settled one shows as failed.
  const activeFailed = AsyncResult.isFailure(library) && !library.waiting;
  const archivedLibrary = useAtomValue(
    forkArtifactsEnvironment.archivedLibrary(target.environmentId, target.projectId),
  );
  const archivedListed = Option.getOrNull(AsyncResult.value(archivedLibrary));
  const archivedItems = archivedListed?.items ?? EMPTY_LIBRARY;
  const archivedFailed = AsyncResult.isFailure(archivedLibrary) && !archivedLibrary.waiting;
  const narrow = useMediaQuery("(max-width: 719px)");
  const [nowMs] = useState(Date.now);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<LibraryView>("folders");
  const [chosenSection, setChosenSection] = useState<LibrarySection | null>(null);
  const [navOpen, setNavOpen] = useState(() => initialLibraryOpen(target, narrow));
  const [fullWidth, setFullWidth] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(
    () => target.artifactKey ?? useArtifactsStore.getState().selection[scope] ?? null,
  );
  const [presentedKey] = useState(target.presentedBy === null ? null : target.artifactKey);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [viewing, setViewing] = useState<ArtifactHistoryEntry | null>(null);
  const [siteFilesOpen, setSiteFilesOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogName | null>(null);
  const [restoreConflict, setRestoreConflict] = useState<ArtifactSummary | null>(null);
  const stageRef = useRef<HTMLElement>(null);

  const restoredRef = useRef<{
    stage: HTMLElement;
    anchor: ReadingAnchor;
    scrollTop: number;
  } | null>(null);

  const keepReadingPosition = (relayout: () => void) => {
    const stage = stageRef.current;
    if (!stage) {
      flushSync(relayout);
      return;
    }
    const restored = restoredRef.current;
    const anchor =
      restored?.stage === stage && restored.scrollTop === stage.scrollTop
        ? restored.anchor
        : captureReadingPosition(stage);
    flushSync(relayout);
    restoreReadingPosition(stage, anchor);
    restoredRef.current = { stage, anchor, scrollTop: stage.scrollTop };
  };

  const activeChosen = selectedKey === null ? null : findArtifactByKey(items, selectedKey);
  const archivedChosen =
    selectedKey === null || activeChosen !== null
      ? null
      : findArtifactByKey(archivedItems, selectedKey);
  const chosen = activeChosen ?? archivedChosen;
  // A link opened onto a list being read again waits for that read before it decides anything.
  const loading =
    (listed === null && !activeFailed) ||
    (selectedKey !== null && chosen === null && library.waiting);
  const archivedLoading =
    (archivedListed === null && !archivedFailed) ||
    (selectedKey !== null && chosen === null && archivedLibrary.waiting);
  // An active miss may still be archived, so nothing stands in for it until both lists answer.
  const resolving = selectedKey !== null && chosen === null && (loading || archivedLoading);
  const section: LibrarySection = chosenSection ?? (archivedChosen ? "archived" : "active");
  const sectionItems = section === "archived" ? archivedItems : items;
  const filtered = sectionItems.filter((artifact) => matchesQuery(artifact, query));
  const tree = section === "active" && view === "folders" ? buildFolderTree(filtered) : null;
  const order = tree
    ? treeOrder(tree)
    : section === "archived"
      ? byArchivedRecent(filtered)
      : byRecent(filtered);
  const linksHere =
    target.artifactKey !== null && selectedKey === target.artifactKey && chosen === null;
  // A list that failed cannot say the linked artifact is gone, so its read error shows instead.
  const linkedFailure =
    linksHere && !resolving
      ? activeFailed
        ? library.cause
        : archivedFailed
          ? archivedLibrary.cause
          : null
      : null;
  const selected =
    resolving || linkedFailure !== null
      ? null
      : section === "archived"
        ? (archivedChosen ?? byArchivedRecent(archivedItems)[0] ?? null)
        : (activeChosen ?? byRecent(items)[0] ?? null);
  const linkedMissing =
    listed !== null &&
    archivedListed !== null &&
    !activeFailed &&
    !archivedFailed &&
    !resolving &&
    linksHere;
  const position = selected ? order.findIndex((artifact) => artifact.key === selected.key) : -1;
  const folders = Array.from(new Set(items.map((artifact) => artifact.folder).filter(Boolean)));
  const autoOpen = new Set(selected ? ancestorPaths(selected.folder) : []);
  const expanded = new Set(
    [...opened, ...autoOpen].filter((path) => opened.has(path) || !closed.has(path)),
  );
  const presentedBy =
    target.presentedBy !== null &&
    selected !== null &&
    presentedKey !== null &&
    (selected.key === presentedKey || findArtifactByKey([selected], presentedKey) !== null)
      ? target.presentedBy
      : null;
  const actor: ArtifactActor = {
    kind: "user",
    label: "User",
    ...(target.threadId === null ? {} : { threadId: target.threadId }),
  };
  const backLabel = target.threadTitle ? `Back to ${target.threadTitle}` : "Close";
  const refresh = () =>
    forkArtifactsEnvironment.refreshProject(registry, target.environmentId, target.projectId);

  const selectKey = (key: string) => {
    setSelectedKey(key);
    setViewing(null);
    setSiteFilesOpen(false);
    rememberSelection(scope, key);
  };

  const select = (artifact: ArtifactSummary) => {
    selectKey(artifact.key);
    if (narrow) setNavOpen(false);
  };

  const showSection = (next: LibrarySection) => {
    setChosenSection(next);
    setQuery("");
    const first = next === "archived" ? byArchivedRecent(archivedItems)[0] : byRecent(items)[0];
    if (first && (selected === null || isArchived(selected) !== (next === "archived"))) {
      selectKey(first.key);
    }
  };

  const step = (delta: 1 | -1) => {
    if (order.length === 0) return;
    const next = position < 0 ? 0 : (position + delta + order.length) % order.length;
    select(order[next]!);
  };

  const toggleFolder = (path: string) => {
    const isOpen = expanded.has(path);
    setOpened((current) => {
      const next = new Set(current);
      if (isOpen) next.delete(path);
      else next.add(path);
      return next;
    });
    setClosed((current) => {
      const next = new Set(current);
      if (isOpen) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const download = (artifact: ArtifactSummary, revision: string | null) => {
    void downloadArtifact(client, artifact, revision).catch((error) =>
      notifyFailure(`Could not download ${artifact.title}`, error),
    );
  };

  const save = async (artifact: ArtifactSummary, text: string, expectedRevision: string) => {
    const updated = await client.update({
      projectId: target.projectId,
      key: artifact.key,
      content: text,
      expectedRevision,
      actor,
    });
    if (updated.key !== artifact.key) selectKey(updated.key);
    refresh();
  };

  const restore = (artifact: ArtifactSummary, entry: ArtifactHistoryEntry) => {
    void client
      .restore({ projectId: target.projectId, key: artifact.key, revision: entry.sha, actor })
      .then((restored) => {
        selectKey(restored.key);
        refresh();
        notify(`Restored ${entry.shortSha}`, "Saved as the newest version. Nothing was lost.");
      })
      .catch((error) => notifyFailure("Could not restore that version", error));
  };

  const copyLink = (artifact: ArtifactSummary) => {
    const link = client.absoluteUrl(artifact.viewerPath);
    if (link === null) {
      toastManager.add({ type: "error", title: "This environment is not connected" });
      return;
    }
    void writeTextToClipboard(link).then(
      () => notify("Link copied", link),
      () => toastManager.add({ type: "error", title: "Could not copy the link" }),
    );
  };

  const openDirect = (artifact: ArtifactSummary) => {
    const link = client.absoluteUrl(artifact.directPath);
    if (link === null) {
      toastManager.add({ type: "error", title: "This environment is not connected" });
      return;
    }
    window.open(link, "_blank", "noopener,noreferrer");
  };

  const create = async (request: NewArtifactRequest) => {
    const description = request.description || undefined;
    let created: ArtifactSummary;
    if (request.type === "write") {
      created = await client.create({
        projectId: target.projectId,
        path: request.path,
        ...(request.title ? { title: request.title } : {}),
        ...(description ? { description } : {}),
        content: request.content,
        actor,
      });
    } else if (request.type === "site") {
      created = await client.upload({
        projectId: target.projectId,
        path: request.path,
        file: request.file,
        title: request.title || undefined,
        description,
        extractZip: true,
        threadId: target.threadId ?? undefined,
      });
    } else {
      const uploaded: ArtifactSummary[] = [];
      for (const file of request.files) {
        uploaded.push(
          await client.upload({
            projectId: target.projectId,
            path: [request.folder, file.name].filter(Boolean).join("/"),
            file,
            description,
            threadId: target.threadId ?? undefined,
          }),
        );
      }
      created = uploaded[0]!;
    }
    setDialog(null);
    selectKey(created.key);
    refresh();
    notify(`Added ${created.title}`);
  };

  const saveDetails = async (artifact: ArtifactSummary, change: ArtifactDetailsChange) => {
    let key = artifact.key;
    if (change.path !== artifact.path) {
      const moved = await client.move({
        projectId: target.projectId,
        key: artifact.key,
        toPath: change.path,
        actor,
      });
      key = artifact.artifactId ?? moved.moved[0]?.artifactId ?? `${PATH_KEY_PREFIX}${change.path}`;
    }
    const title = change.title || null;
    const description = change.description || null;
    if (title !== artifact.title || description !== artifact.description) {
      const updated = await client.update({
        projectId: target.projectId,
        key,
        ...(title === artifact.title ? {} : { title }),
        ...(description === artifact.description ? {} : { description }),
        actor,
      });
      key = updated.key;
    }
    setDialog(null);
    selectKey(key);
    refresh();
    notify("Saved", "Links to it follow it to its new place.");
  };

  const remove = async (artifact: ArtifactSummary) => {
    const next = order[position + 1] ?? order[position - 1] ?? null;
    await client.delete({ projectId: target.projectId, key: artifact.key, actor });
    setDialog(null);
    if (isArchived(artifact)) setChosenSection("archived");
    if (next && next.key !== artifact.key) selectKey(next.key);
    else setSelectedKey(null);
    refresh();
    notify(`Deleted ${artifact.title}`, `Removed from ${target.projectName}.`);
  };

  const unarchive = async (artifact: ArtifactSummary, toPath?: string) => {
    const restored = await client.unarchive({
      projectId: target.projectId,
      key: artifact.key,
      ...(toPath === undefined ? {} : { toPath }),
      actor,
    });
    setRestoreConflict(null);
    setChosenSection("active");
    setQuery("");
    selectKey(restored.key);
    refresh();
    notify(`Restored ${restored.title}`, restored.path);
  };

  const restoreFromArchive = (artifact: ArtifactSummary) => {
    void unarchive(artifact).catch((error) => {
      if (toArtifactRequestError(error).code === "already_exists") setRestoreConflict(artifact);
      else notifyFailure(`Could not restore ${artifact.title}`, error);
    });
  };

  const archive = (artifact: ArtifactSummary) => {
    const next = order[position + 1] ?? order[position - 1] ?? null;
    void client
      .archive({ projectId: target.projectId, key: artifact.key, actor })
      .then((archived) => {
        selectKey(next && next.key !== artifact.key ? next.key : archived.key);
        refresh();
        const id = toastManager.add({
          type: "success",
          title: `Archived ${artifact.title}`,
          description: "Kept in Archived. Links still open it.",
          actionProps: {
            children: "Undo",
            onClick: () => {
              toastManager.close(id);
              restoreFromArchive(archived);
            },
          },
        });
      })
      .catch((error) => notifyFailure(`Could not archive ${artifact.title}`, error));
  };

  const github: GithubBackupActions = {
    setDefaultOrg: async (org) => {
      await client.setDefaultGithubOrg(org);
      refresh();
    },
    createRemote: async ({ org, repoName }) => {
      await client.createRemote({
        projectId: target.projectId,
        org,
        ...(repoName ? { repoName } : {}),
      });
      refresh();
      notify("Backup repo created", "A private GitHub repo now keeps a copy.");
    },
    connectRemote: async ({ remoteUrl, branch }) => {
      await client.connectRemote({ projectId: target.projectId, remoteUrl, branch });
      refresh();
      notify("Backup repo connected");
    },
    sync: async (direction) => {
      await client.syncRemote({ projectId: target.projectId, direction });
      refresh();
      notify(direction === "push" ? "Pushed to GitHub" : "Pulled from GitHub");
    },
    disconnect: async () => {
      await client.disconnectRemote(target.projectId);
      refresh();
      notify("Backup disconnected", "Your artifacts stay on this machine.");
    },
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
      <ArtifactsHomeContext value={target}>
        <div className="flex h-full min-h-0 flex-col bg-background/70">
          <div className="flex h-12 shrink-0 items-center gap-1 border-b ps-2 pe-2">
            <IconButton
              label={navOpen ? "Hide library" : "Show library"}
              aria-pressed={navOpen}
              onClick={() => keepReadingPosition(() => setNavOpen((open) => !open))}
            >
              <PanelLeftIcon />
            </IconButton>
            <LibraryBigIcon aria-hidden className="ms-1 size-3.5 shrink-0 text-primary" />
            <h2 className="shrink-0 text-sm font-semibold">Artifacts</h2>
            <span className="hidden min-w-0 truncate text-xs text-muted-foreground sm:block">
              {target.projectName}
            </span>
            <span className="min-w-2 flex-1" />
            {selected ? (
              <Popover>
                <PopoverTrigger
                  render={<Button size="xs" variant="ghost-muted" aria-label="History" />}
                >
                  <HistoryIcon />
                  <span className="hidden lg:inline">History</span>
                </PopoverTrigger>
                <PopoverPopup width="md" align="end" padding="compact">
                  <PopoverTitle>History</PopoverTitle>
                  <HistoryList
                    target={target}
                    artifactKey={selected.key}
                    editedOnDisk={isEditedOnDisk(selected.revision)}
                    viewingRevision={viewing?.sha ?? null}
                    nowMs={nowMs}
                    onView={setViewing}
                  />
                </PopoverPopup>
              </Popover>
            ) : null}
            {selected ? (
              <Menu>
                <MenuTrigger
                  render={<Button size="icon-xs" variant="ghost-muted" aria-label="More actions" />}
                >
                  <EllipsisIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  {selected.kind === "site" ? (
                    <MenuItem onClick={() => setSiteFilesOpen(true)}>
                      <FolderCodeIcon />
                      Inspect site files
                    </MenuItem>
                  ) : null}
                  {isArchived(selected) ? (
                    <MenuItem onClick={() => restoreFromArchive(selected)}>
                      <ArchiveRestoreIcon />
                      Restore to library
                    </MenuItem>
                  ) : (
                    <MenuItem onClick={() => setDialog("details")}>
                      <PencilIcon />
                      Rename, move, or details
                    </MenuItem>
                  )}
                  <MenuItem onClick={() => download(selected, viewing?.sha ?? null)}>
                    <DownloadIcon />
                    {selected.kind === "site" ? "Download .zip" : "Download"}
                  </MenuItem>
                  <MenuItem onClick={() => openDirect(selected)}>
                    <ExternalLinkIcon />
                    Open direct link
                  </MenuItem>
                  <MenuItem onClick={() => copyLink(selected)}>
                    <Link2Icon />
                    Copy link
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem onClick={() => setDialog("github")}>
                    <CloudIcon />
                    GitHub backup
                  </MenuItem>
                  <MenuSeparator />
                  {isArchived(selected) ? null : (
                    <MenuItem onClick={() => archive(selected)}>
                      <ArchiveIcon />
                      Archive
                    </MenuItem>
                  )}
                  <MenuItem variant="destructive" onClick={() => setDialog("delete")}>
                    <Trash2Icon />
                    {isArchived(selected) ? "Delete permanently…" : "Delete from project…"}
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
              onClick={() => keepReadingPosition(() => setFullWidth((full) => !full))}
            >
              {fullWidth ? <Minimize2Icon /> : <Maximize2Icon />}
            </IconButton>
            <BarSeparator className="max-sm:hidden" />
            <Button
              size="xs"
              variant="ghost"
              className="min-w-0 shrink max-sm:shrink-0"
              aria-label={backLabel}
              onClick={closeArtifacts}
            >
              <span className="max-w-44 truncate max-sm:hidden">{backLabel}</span>
              <XIcon />
            </Button>
          </div>
          <div className="relative flex min-h-0 flex-1">
            {navOpen ? (
              <ArtifactsNav
                className={
                  narrow ? "absolute inset-y-0 start-0 z-20 bg-popover shadow-xl" : undefined
                }
                section={section}
                onSection={showSection}
                total={sectionItems.length}
                archivedCount={archivedItems.length}
                loading={section === "archived" ? archivedLoading : loading}
                nowMs={nowMs}
                query={query}
                onQuery={setQuery}
                view={view}
                onView={setView}
                tree={tree}
                order={order}
                selectedKey={selected?.key ?? null}
                onSelect={select}
                expanded={expanded}
                onToggleFolder={toggleFolder}
                onNew={() => setDialog("new")}
              />
            ) : null}
            <div className="relative min-w-0 flex-1">
              <main
                key={selected?.key ?? "empty"}
                ref={stageRef}
                tabIndex={-1}
                aria-label={selected?.title ?? "Artifacts"}
                className="h-full overflow-y-auto bg-background outline-none scrollbar-gutter-both"
              >
                {linkedMissing ? (
                  <p
                    role="status"
                    className="mx-5 mt-5 rounded-lg border px-3 py-2 text-sm text-muted-foreground sm:mx-8"
                  >
                    That artifact is no longer in {target.projectName}.
                    {selected ? " Showing the most recent one." : ""}
                  </p>
                ) : null}
                {selected ? (
                  <SelectedArtifact
                    key={`${selected.key}:${viewing?.sha ?? ""}`}
                    target={target}
                    artifact={selected}
                    viewing={viewing}
                    presentedBy={presentedBy}
                    fullWidth={fullWidth}
                    nowMs={nowMs}
                    siteFilesOpen={siteFilesOpen}
                    onSiteFiles={setSiteFilesOpen}
                    onSave={(text, expectedRevision) => save(selected, text, expectedRevision)}
                    onRestore={(entry) => restore(selected, entry)}
                    onUnarchive={() => restoreFromArchive(selected)}
                    onBackToCurrent={() => setViewing(null)}
                    onReload={refresh}
                    onDownload={() => download(selected, viewing?.sha ?? null)}
                  />
                ) : linkedFailure !== null ? (
                  <ReadFailure
                    title="This artifact could not be opened"
                    cause={linkedFailure}
                    onRetry={refresh}
                  />
                ) : listed === null && activeFailed ? (
                  <ReadFailure
                    title="The artifact library could not be loaded"
                    cause={library.cause}
                    onRetry={refresh}
                  />
                ) : loading || resolving || (section === "archived" && archivedLoading) ? (
                  <p className="p-8 text-sm text-muted-foreground" role="status">
                    Loading {target.projectName} artifacts…
                  </p>
                ) : section === "archived" && archivedListed === null && archivedFailed ? (
                  <ReadFailure
                    title="Archived artifacts could not be loaded"
                    cause={archivedLibrary.cause}
                    onRetry={refresh}
                  />
                ) : section === "archived" ? (
                  <div className="grid h-full place-items-center p-8 text-center">
                    <div>
                      <p className="font-serif text-2xl">Nothing archived</p>
                      <p className="mt-2 text-sm text-muted-foreground">
                        Archived artifacts from {target.projectName} will appear here.
                      </p>
                      <Button
                        className="mt-4"
                        variant="outline"
                        onClick={() => showSection("active")}
                      >
                        Back to active library
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="grid h-full place-items-center p-8 text-center">
                    <div>
                      <p className="font-serif text-2xl">Nothing here yet</p>
                      <p className="mt-2 text-sm text-muted-foreground">
                        Things you make with your agents in {target.projectName} will collect here.
                      </p>
                      <Button className="mt-4" variant="outline" onClick={() => setDialog("new")}>
                        New or upload
                      </Button>
                    </div>
                  </div>
                )}
              </main>
            </div>
          </div>
        </div>
      </ArtifactsHomeContext>
      {dialog === "details" && selected ? (
        <DetailsDialog
          artifact={selected}
          folders={folders}
          onClose={() => setDialog(null)}
          onSave={(change) => saveDetails(selected, change)}
        />
      ) : null}
      {dialog === "delete" && selected ? (
        <DeleteDialog
          artifact={selected}
          projectName={target.projectName}
          onClose={() => setDialog(null)}
          onDelete={() => remove(selected)}
        />
      ) : null}
      {restoreConflict ? (
        <RestoreConflictDialog
          artifact={restoreConflict}
          occupiedPaths={items.map((item) => item.path)}
          onClose={() => setRestoreConflict(null)}
          onRestore={(toPath) => unarchive(restoreConflict, toPath)}
        />
      ) : null}
      {dialog === "new" ? (
        <NewArtifactDialog
          folders={folders}
          defaultFolder={selected?.folder ?? ""}
          onClose={() => setDialog(null)}
          onSubmit={create}
        />
      ) : null}
      {dialog === "github" ? (
        <GithubBackupDialog
          environmentId={target.environmentId}
          projectId={target.projectId}
          projectName={target.projectName}
          actions={github}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </DialogPopup>
  );
}
