/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { folderLabel, type ArtifactTreeNode } from "@t3tools/client-runtime/fork/artifacts-model";
import type { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import { ChevronRightIcon, FolderIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { ArtifactIcon } from "./ArtifactIcon";

export type LibraryView = "folders" | "recent";

const ROW_CLASS =
  "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md pe-2 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function ArtifactRow(props: {
  readonly artifact: ArtifactSummary;
  readonly depth: number;
  readonly selected: boolean;
  readonly subtitle: boolean;
  readonly onSelect: (artifact: ArtifactSummary) => void;
}) {
  const folder = folderLabel(props.artifact.folder);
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
        kind={props.artifact.kind}
        className={props.selected ? "text-primary" : "text-muted-foreground"}
      />
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{props.artifact.title}</span>
        {props.subtitle && folder ? (
          <span className="truncate font-normal text-2xs text-muted-foreground">{folder}</span>
        ) : null}
      </span>
    </button>
  );
}

function FolderRows(props: {
  readonly nodes: readonly ArtifactTreeNode[];
  readonly expanded: ReadonlySet<string>;
  readonly forceOpen: boolean;
  readonly selectedKey: string | null;
  readonly onToggleFolder: (path: string) => void;
  readonly onSelect: (artifact: ArtifactSummary) => void;
}) {
  return props.nodes.map((node) => {
    if (node.type === "artifact") {
      return (
        <ArtifactRow
          key={node.artifact.key}
          artifact={node.artifact}
          depth={node.depth + 1}
          selected={node.artifact.key === props.selectedKey}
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
  readonly total: number;
  readonly loading: boolean;
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly view: LibraryView;
  readonly onView: (view: LibraryView) => void;
  /** The folder tree, when the library shows folders; otherwise `order` is the list. */
  readonly tree: readonly ArtifactTreeNode[] | null;
  readonly order: readonly ArtifactSummary[];
  readonly selectedKey: string | null;
  readonly onSelect: (artifact: ArtifactSummary) => void;
  readonly expanded: ReadonlySet<string>;
  readonly onToggleFolder: (path: string) => void;
  readonly onNew: () => void;
}) {
  const searching = props.query.trim().length > 0;
  return (
    <aside
      aria-label="Artifact library"
      className={cn("flex w-65 shrink-0 flex-col gap-2.5 border-e px-2.5 pt-3", props.className)}
    >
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
          {props.loading
            ? "Loading…"
            : searching
              ? `${props.order.length} of ${props.total} match`
              : `${props.total} ${props.total === 1 ? "artifact" : "artifacts"}`}
        </span>
        {props.total > 0 ? (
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
            selectedKey={props.selectedKey}
            onToggleFolder={props.onToggleFolder}
            onSelect={props.onSelect}
          />
        ) : (
          props.order.map((artifact) => (
            <ArtifactRow
              key={artifact.key}
              artifact={artifact}
              depth={0}
              selected={artifact.key === props.selectedKey}
              subtitle
              onSelect={props.onSelect}
            />
          ))
        )}
        {props.order.length === 0 && !props.loading ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">
            {searching ? "Nothing matches." : "This project has no artifacts yet."}
          </p>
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
        </button>
      </div>
    </aside>
  );
}
