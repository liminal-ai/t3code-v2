/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import { toArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import {
  folderLabel,
  isArchived,
  joinArtifactPath,
  suggestedRestorePath,
} from "@t3tools/client-runtime/fork/artifacts-model";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactRemoteView, ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useId, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    return action().then(
      () => setBusy(false),
      (cause: unknown) => {
        setError(toArtifactRequestError(cause).message);
        setBusy(false);
      },
    );
  };
  return { busy, error, run };
}

function SmallDialog(props: {
  readonly title: string;
  readonly description: string;
  readonly onClose: () => void;
  readonly onSubmit?: () => void;
  readonly error?: string | null;
  readonly className?: string;
  readonly children: ReactNode;
  readonly footer: ReactNode;
}) {
  const body = (
    <>
      <DialogHeader>
        <DialogTitle>{props.title}</DialogTitle>
        <DialogDescription>{props.description}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-3">
          {props.children}
          {props.error ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {props.error}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        {props.footer}
      </DialogFooter>
    </>
  );
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup className={props.className ?? "max-w-md"} showCloseButton={false}>
        {props.onSubmit ? (
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              props.onSubmit?.();
            }}
          >
            {body}
          </form>
        ) : (
          body
        )}
      </DialogPopup>
    </Dialog>
  );
}

function Field(props: { readonly label: string; readonly children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{props.label}</Label>
      {props.children(id)}
    </div>
  );
}

function TextField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly list?: string;
}) {
  return (
    <Field label={props.label}>
      {(id) => (
        <Input
          nativeInput
          id={id}
          list={props.list}
          value={props.value}
          placeholder={props.placeholder}
          onChange={(event) => props.onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function FolderField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly folders: readonly string[];
}) {
  const listId = useId();
  return (
    <>
      <TextField
        label="Folder"
        value={props.value}
        onChange={props.onChange}
        placeholder="travel/florida"
        list={listId}
      />
      <datalist id={listId}>
        {props.folders.map((folder) => (
          <option key={folder} value={folder} label={folderLabel(folder)} />
        ))}
      </datalist>
    </>
  );
}

function DescriptionField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <TextField
      label="Short description (optional)"
      value={props.value}
      onChange={props.onChange}
      placeholder="What it is, in a line"
    />
  );
}

export type WriteFormat = "markdown" | "html" | "text";

const WRITE_EXTENSIONS: Record<WriteFormat, string> = {
  markdown: ".md",
  html: ".html",
  text: ".txt",
};

export type NewArtifactRequest =
  | {
      readonly type: "write";
      readonly path: string;
      readonly title: string;
      readonly description: string;
      readonly content: string;
    }
  | {
      readonly type: "upload";
      readonly folder: string;
      readonly files: readonly File[];
      readonly description: string;
    }
  | {
      readonly type: "site";
      readonly path: string;
      readonly file: File;
      readonly title: string;
      readonly description: string;
    };

function withExtension(name: string, extension: string): string {
  const trimmed = name.trim();
  return /\.[a-z0-9]+$/i.test(trimmed) ? trimmed : `${trimmed}${extension}`;
}

function nameFromTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function NewArtifactDialog(props: {
  readonly folders: readonly string[];
  readonly defaultFolder: string;
  readonly onClose: () => void;
  readonly onSubmit: (request: NewArtifactRequest) => Promise<void>;
}) {
  const [mode, setMode] = useState<"write" | "upload" | "site">("write");
  const [format, setFormat] = useState<WriteFormat>("markdown");
  const [folder, setFolder] = useState(props.defaultFolder);
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [files, setFiles] = useState<readonly File[]>([]);
  const action = useAction();
  const fileName = name.trim() || nameFromTitle(title);
  const siteFile = files[0];
  const siteName = name.trim() || (siteFile ? siteFile.name.replace(/\.zip$/i, "") : "");
  const ready =
    mode === "write"
      ? fileName.length > 0
      : mode === "upload"
        ? files.length > 0
        : siteFile !== undefined && siteName.length > 0;

  const submit = () => {
    if (!ready || action.busy) return;
    void action.run(() => {
      if (mode === "write") {
        return props.onSubmit({
          type: "write",
          path: joinArtifactPath(folder, withExtension(fileName, WRITE_EXTENSIONS[format])),
          title: title.trim(),
          description: description.trim(),
          content,
        });
      }
      if (mode === "upload") {
        return props.onSubmit({ type: "upload", folder, files, description: description.trim() });
      }
      return props.onSubmit({
        type: "site",
        path: joinArtifactPath(folder, siteName),
        file: siteFile!,
        title: title.trim(),
        description: description.trim(),
      });
    });
  };

  return (
    <SmallDialog
      title="New or upload"
      description="Saved in this project's library, with its history kept in Git."
      onClose={props.onClose}
      onSubmit={submit}
      error={action.error}
      footer={
        <Button type="submit" disabled={!ready || action.busy}>
          {action.busy ? "Saving…" : mode === "write" ? "Create" : "Upload"}
        </Button>
      }
    >
      <ToggleGroup
        className="w-full"
        aria-label="What to add"
        value={[mode]}
        onValueChange={(value) => {
          const [next] = value;
          if (next === "write" || next === "upload" || next === "site") {
            setMode(next);
            setFiles([]);
          }
        }}
      >
        <Toggle value="write" className="flex-1">
          Write
        </Toggle>
        <Toggle value="upload" className="flex-1">
          Upload files
        </Toggle>
        <Toggle value="site" className="flex-1">
          Upload site (.zip)
        </Toggle>
      </ToggleGroup>
      {mode === "write" ? (
        <ToggleGroup
          aria-label="Format"
          value={[format]}
          onValueChange={(value) => {
            const [next] = value;
            if (next === "markdown" || next === "html" || next === "text") setFormat(next);
          }}
        >
          <Toggle value="markdown">Markdown</Toggle>
          <Toggle value="html">HTML</Toggle>
          <Toggle value="text">Text</Toggle>
        </ToggleGroup>
      ) : (
        <Field label={mode === "site" ? "Site .zip" : "Files"}>
          {(id) => (
            <Input
              nativeInput
              id={id}
              type="file"
              multiple={mode === "upload"}
              accept={mode === "site" ? ".zip,application/zip" : undefined}
              onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
            />
          )}
        </Field>
      )}
      <FolderField value={folder} onChange={setFolder} folders={props.folders} />
      {mode === "upload" ? null : (
        <>
          <TextField
            label={mode === "site" ? "Site folder name" : "File name"}
            value={name}
            onChange={setName}
            placeholder={
              mode === "site"
                ? siteFile
                  ? siteFile.name.replace(/\.zip$/i, "")
                  : "trip-companion"
                : `${fileName || "grocery-list"}${WRITE_EXTENSIONS[format]}`
            }
          />
          <TextField
            label="Title (optional)"
            value={title}
            onChange={setTitle}
            placeholder="Grocery list"
          />
        </>
      )}
      <DescriptionField value={description} onChange={setDescription} />
      {mode === "write" ? (
        <Field label="Content">
          {(id) => (
            <Textarea
              id={id}
              value={content}
              rows={6}
              placeholder={format === "markdown" ? "- [ ] Milk\n- [ ] Eggs" : ""}
              onChange={(event) => setContent(event.target.value)}
            />
          )}
        </Field>
      ) : null}
    </SmallDialog>
  );
}

export interface ArtifactDetailsChange {
  readonly path: string;
  readonly title: string;
  readonly description: string;
}

export function DetailsDialog(props: {
  readonly artifact: ArtifactSummary;
  readonly folders: readonly string[];
  readonly onClose: () => void;
  readonly onSave: (change: ArtifactDetailsChange) => Promise<void>;
}) {
  const [path, setPath] = useState(props.artifact.path);
  const [title, setTitle] = useState(props.artifact.title);
  const [description, setDescription] = useState(props.artifact.description ?? "");
  const listId = useId();
  const action = useAction();
  const ready = path.trim().length > 0;
  return (
    <SmallDialog
      title="Rename, move, or details"
      description="Links to it keep working: they follow the artifact, not its old path."
      onClose={props.onClose}
      error={action.error}
      onSubmit={() => {
        if (!ready || action.busy) return;
        void action.run(() =>
          props.onSave({ path: path.trim(), title: title.trim(), description: description.trim() }),
        );
      }}
      footer={
        <Button type="submit" disabled={!ready || action.busy}>
          {action.busy ? "Saving…" : "Save"}
        </Button>
      }
    >
      <TextField label="Path" value={path} onChange={setPath} list={listId} />
      <datalist id={listId}>
        {props.folders.map((folder) => (
          <option key={folder} value={`${folder}/${props.artifact.path.split("/").at(-1)}`} />
        ))}
      </datalist>
      <TextField label="Title" value={title} onChange={setTitle} />
      <DescriptionField value={description} onChange={setDescription} />
    </SmallDialog>
  );
}

export function DeleteDialog(props: {
  readonly artifact: ArtifactSummary;
  readonly projectName: string;
  readonly onClose: () => void;
  readonly onDelete: () => Promise<void>;
}) {
  const action = useAction();
  const archived = isArchived(props.artifact);
  return (
    <SmallDialog
      title={
        archived
          ? `Delete “${props.artifact.title}” permanently?`
          : `Delete “${props.artifact.title}”?`
      }
      description={`Removes it from ${props.projectName} for every thread. Its Git history keeps the old versions.`}
      onClose={props.onClose}
      error={action.error}
      footer={
        <Button
          variant="destructive"
          disabled={action.busy}
          onClick={() => void action.run(props.onDelete)}
        >
          {action.busy ? "Deleting…" : archived ? "Delete permanently" : "Delete from project"}
        </Button>
      }
    >
      <p className="text-sm text-muted-foreground">
        {archived
          ? "It leaves Archived, and chat links to it will show it as missing."
          : "Chat links to it will show it as missing. Archive it instead if you want to keep links working and restore it later."}
      </p>
    </SmallDialog>
  );
}

export function RestoreConflictDialog(props: {
  readonly artifact: ArtifactSummary;
  readonly occupiedPaths: readonly string[];
  readonly onClose: () => void;
  readonly onRestore: (toPath: string) => Promise<void>;
}) {
  const [path, setPath] = useState(() =>
    suggestedRestorePath(props.artifact.path, props.artifact.kind, props.occupiedPaths),
  );
  const parentTaken = props.occupiedPaths.some((occupied) =>
    props.artifact.path.startsWith(`${occupied}/`),
  );
  const action = useAction();
  const ready = path.trim().length > 0 && path.trim() !== props.artifact.path;
  return (
    <SmallDialog
      title={`Restore “${props.artifact.title}”`}
      description={
        parentTaken
          ? `${props.artifact.path} cannot be restored at its old path. Choose a new path to restore it.`
          : `${props.artifact.path} is now used by another artifact. Choose a new path to restore it.`
      }
      onClose={props.onClose}
      error={action.error}
      onSubmit={() => {
        if (!ready || action.busy) return;
        void action.run(() => props.onRestore(path.trim()));
      }}
      footer={
        <Button type="submit" disabled={!ready || action.busy}>
          {action.busy ? "Restoring…" : "Restore"}
        </Button>
      }
    >
      <TextField label="Restore to" value={path} onChange={setPath} />
    </SmallDialog>
  );
}

function RemoteStatus(props: { readonly remote: ArtifactRemoteView }) {
  const { remote } = props;
  if (remote.remoteUrl === null) {
    return <p className="text-sm text-muted-foreground">Not backed up. Everything stays local.</p>;
  }
  return (
    <div className="rounded-lg border px-3 py-2 text-sm">
      <p className="truncate font-medium">
        {remote.remoteOwner && remote.remoteRepo
          ? `${remote.remoteOwner}/${remote.remoteRepo}`
          : remote.remoteUrl}
      </p>
      <p className="text-xs text-muted-foreground">
        Branch {remote.remoteBranch}
        {remote.visibility === "private" ? " · private" : ""}
        {remote.lastSyncedAt ? ` · last synced ${remote.lastSyncedAt}` : " · never synced"}
      </p>
      {remote.lastSyncError ? (
        <p className="mt-1 text-xs text-destructive-foreground">{remote.lastSyncError}</p>
      ) : null}
    </div>
  );
}

export interface GithubBackupActions {
  readonly setDefaultOrg: (org: string | null) => Promise<void>;
  readonly createRemote: (input: {
    readonly org: string;
    readonly repoName: string;
  }) => Promise<void>;
  readonly connectRemote: (input: {
    readonly remoteUrl: string;
    readonly branch: string;
  }) => Promise<void>;
  readonly sync: (direction: "push" | "pull") => Promise<void>;
  readonly disconnect: () => Promise<void>;
}

/** Optional: the library is local-first, and a private GitHub repo only backs it up. */
export function GithubBackupDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly actions: GithubBackupActions;
  readonly onClose: () => void;
}) {
  const result = useAtomValue(
    forkArtifactsEnvironment.remote(props.environmentId, props.projectId),
  );
  const remote = AsyncResult.isSuccess(result) ? result.value : null;
  const [org, setOrg] = useState<string | null>(null);
  const [repoName, setRepoName] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const action = useAction();
  const orgValue = org ?? remote?.defaultGithubOrg ?? "";
  return (
    <SmallDialog
      title="GitHub backup"
      description={`Optional. ${props.projectName}'s artifacts live on this machine in Git; a private GitHub repo can keep a copy.`}
      onClose={props.onClose}
      error={
        action.error ??
        (AsyncResult.isFailure(result) ? "The backup settings could not be read." : null)
      }
      className="max-w-lg"
      footer={null}
    >
      {remote === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <RemoteStatus remote={remote} />
          {remote.remoteUrl === null ? (
            <>
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <TextField
                    label="GitHub owner or org"
                    value={orgValue}
                    onChange={setOrg}
                    placeholder="my-org"
                  />
                </div>
                <Button
                  variant="outline"
                  disabled={action.busy || orgValue.trim() === (remote.defaultGithubOrg ?? "")}
                  onClick={() =>
                    void action.run(() => props.actions.setDefaultOrg(orgValue.trim() || null))
                  }
                >
                  Save as default
                </Button>
              </div>
              <TextField
                label="New private repo name (optional)"
                value={repoName}
                onChange={setRepoName}
                placeholder="artifacts-project"
              />
              <Button
                disabled={action.busy || orgValue.trim().length === 0}
                onClick={() =>
                  void action.run(() =>
                    props.actions.createRemote({ org: orgValue.trim(), repoName: repoName.trim() }),
                  )
                }
              >
                Create private repo and back up
              </Button>
              <div className="border-t pt-3">
                <TextField
                  label="Or connect an existing repo"
                  value={remoteUrl}
                  onChange={setRemoteUrl}
                  placeholder="git@github.com:me/artifacts.git"
                />
                <div className="mt-2 flex items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <TextField label="Branch" value={branch} onChange={setBranch} />
                  </div>
                  <Button
                    variant="outline"
                    disabled={action.busy || remoteUrl.trim().length === 0}
                    onClick={() =>
                      void action.run(() =>
                        props.actions.connectRemote({
                          remoteUrl: remoteUrl.trim(),
                          branch: branch.trim() || "main",
                        }),
                      )
                    }
                  >
                    Connect
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={action.busy}
                onClick={() => void action.run(() => props.actions.sync("push"))}
              >
                Push
              </Button>
              <Button
                variant="outline"
                disabled={action.busy}
                onClick={() => void action.run(() => props.actions.sync("pull"))}
              >
                Pull
              </Button>
              <span className="flex-1" />
              <Button
                variant="ghost"
                disabled={action.busy}
                onClick={() => void action.run(props.actions.disconnect)}
              >
                Disconnect
              </Button>
            </div>
          )}
        </>
      )}
    </SmallDialog>
  );
}
