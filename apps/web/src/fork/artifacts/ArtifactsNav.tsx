/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { ChevronRightIcon, FolderIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { ArtifactIcon } from "./ArtifactIcon";
import type { ArtifactsTab } from "./artifactsStore";
import { folderLabel, type Artifact, type ArtifactTreeNode } from "./model";

export type ProjectView = "folders" | "recent";

const ROW_CLASS =
  "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md pe-2 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function ArtifactRow(props: {
  readonly artifact: Artifact;
  readonly depth: number;
  readonly selected: boolean;
  readonly subtitle: boolean;
  readonly onSelect: (artifact: Artifact) => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        ROW_CLASS,
        props.subtitle && "py-1",
        props.selected && "bg-accent font-medium text-foreground",
      )}
      style={{ paddingInlineStart: 8 + props.depth * 14 }}
      aria-current={props.selected ? "true" : undefined}
      data-artifact-row={props.artifact.title}
      onClick={() => props.onSelect(props.artifact)}
    >
      <ArtifactIcon
        artifact={props.artifact}
        className={props.selected ? "text-primary" : "text-muted-foreground"}
      />
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{props.artifact.title}</span>
        {props.subtitle && props.artifact.folder.length > 0 ? (
          <span className="truncate font-normal text-2xs text-muted-foreground">
            {folderLabel(props.artifact.folder)}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function FolderRows(props: {
  readonly nodes: readonly ArtifactTreeNode[];
  readonly expanded: ReadonlySet<string>;
  readonly forceOpen: boolean;
  readonly selectedId: string | null;
  readonly onToggleFolder: (path: string) => void;
  readonly onSelect: (artifact: Artifact) => void;
}) {
  return props.nodes.map((node) => {
    if (node.type === "artifact") {
      return (
        <ArtifactRow
          key={node.artifact.id}
          artifact={node.artifact}
          depth={node.depth + 1}
          selected={node.artifact.id === props.selectedId}
          subtitle={false}
          onSelect={props.onSelect}
        />
      );
    }
    const open = props.forceOpen || props.expanded.has(node.path);
    return (
      <div key={node.path} role="group" aria-label={node.name}>
        <button
          type="button"
          className={cn(ROW_CLASS, "font-medium")}
          style={{ paddingInlineStart: 4 + node.depth * 14 }}
          aria-expanded={open}
          onClick={() => props.onToggleFolder(node.path)}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
          />
          <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {open ? null : (
            <span className="text-2xs font-normal text-muted-foreground tabular-nums">
              {node.count}
            </span>
          )}
        </button>
        {open ? <FolderRows {...props} nodes={node.children} /> : null}
      </div>
    );
  });
}

export function ArtifactsNav(props: {
  readonly className?: string | undefined;
  readonly tab: ArtifactsTab;
  readonly onTab: (tab: ArtifactsTab) => void;
  /** Null when the library opened without a thread of this project. */
  readonly threadTitle: string | null;
  readonly threadCount: number;
  readonly projectCount: number;
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly view: ProjectView;
  readonly onView: (view: ProjectView) => void;
  /** The folder tree, when the project shows folders; otherwise `order` is the list. */
  readonly tree: readonly ArtifactTreeNode[] | null;
  readonly order: readonly Artifact[];
  readonly selectedId: string | null;
  readonly onSelect: (artifact: Artifact) => void;
  readonly expanded: ReadonlySet<string>;
  readonly onToggleFolder: (path: string) => void;
  readonly onDetach: (artifact: Artifact) => void;
  readonly onNew: () => void;
}) {
  const searching = props.query.trim().length > 0;
  const total = props.tab === "thread" ? props.threadCount : props.projectCount;
  return (
    <aside
      aria-label="Artifact library"
      className={cn("flex w-65 shrink-0 flex-col gap-2.5 border-e px-2.5 pt-3", props.className)}
    >
      {props.threadTitle === null ? null : (
        <ToggleGroup
          className="w-full"
          aria-label="Show artifacts from"
          value={[props.tab]}
          onValueChange={(value) => {
            const [next] = value;
            if (next === "thread" || next === "project") props.onTab(next);
          }}
        >
          <Toggle value="thread" className="flex-1">
            Thread · {props.threadCount}
          </Toggle>
          <Toggle value="project" className="flex-1">
            Project · {props.projectCount}
          </Toggle>
        </ToggleGroup>
      )}
      <label className="flex h-8 items-center gap-2 rounded-lg border border-input px-2 text-muted-foreground focus-within:ring-2 focus-within:ring-ring focus-within:ring-inset">
        <SearchIcon aria-hidden className="size-3.5 shrink-0" />
        <input
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder"
          placeholder="Find an artifact"
          aria-label="Find an artifact"
          value={props.query}
          onChange={(event) => props.onQuery(event.target.value)}
        />
        {searching ? (
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label="Clear search"
            onClick={() => props.onQuery("")}
          >
            <XIcon />
          </Button>
        ) : null}
      </label>
      <div className="flex h-6 items-center justify-between gap-2 px-1 text-2xs text-muted-foreground">
        <span aria-live="polite" className="tabular-nums">
          {searching
            ? `${props.order.length} of ${total} match`
            : props.tab === "thread"
              ? `Attached to ${props.threadTitle}`
              : `${total} artifacts`}
        </span>
        {props.tab === "project" && props.projectCount > 0 ? (
          <ToggleGroup
            aria-label="Arrange by"
            value={[props.view]}
            onValueChange={(value) => {
              const [next] = value;
              if (next === "folders" || next === "recent") props.onView(next);
            }}
          >
            <Toggle value="folders">Folders</Toggle>
            <Toggle value="recent">Recent</Toggle>
          </ToggleGroup>
        ) : null}
      </div>
      <nav aria-label="Artifacts" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {props.tree ? (
          <FolderRows
            nodes={props.tree}
            expanded={props.expanded}
            forceOpen={searching}
            selectedId={props.selectedId}
            onToggleFolder={props.onToggleFolder}
            onSelect={props.onSelect}
          />
        ) : (
          props.order.map((artifact) => (
            <div key={artifact.id} className="group/row relative flex items-center">
              <ArtifactRow
                artifact={artifact}
                depth={0}
                selected={artifact.id === props.selectedId}
                subtitle
                onSelect={props.onSelect}
              />
              {props.tab === "thread" ? (
                <span className="absolute end-1 opacity-0 group-hover/row:opacity-100 focus-within:opacity-100">
                  <Button
                    size="micro"
                    variant="ghost-muted"
                    aria-label={`Detach ${artifact.title}`}
                    onClick={() => props.onDetach(artifact)}
                  >
                    Detach
                  </Button>
                </span>
              ) : null}
            </div>
          ))
        )}
        {props.order.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">
            {searching
              ? "Nothing matches."
              : props.tab === "thread"
                ? "Nothing attached to this thread yet."
                : "This project has no artifacts yet."}
          </p>
        ) : null}
        {props.tab === "thread" && !searching ? (
          <button
            type="button"
            className={cn(ROW_CLASS, "mt-1 ps-2 text-muted-foreground hover:text-foreground")}
            onClick={() => props.onTab("project")}
          >
            <PlusIcon aria-hidden className="size-4 shrink-0" />
            Attach from project
          </button>
        ) : null}
      </nav>
      <div className="-mx-2.5 border-t px-2.5 py-2">
        <button
          type="button"
          className={cn(ROW_CLASS, "ps-2 text-muted-foreground hover:text-foreground")}
          onClick={props.onNew}
        >
          <PlusIcon aria-hidden className="size-4 shrink-0" />
          New or upload
          <span className="ms-auto text-2xs">sample</span>
        </button>
      </div>
    </aside>
  );
}
