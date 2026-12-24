/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { Trash2Icon, UnlinkIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { cn, randomUUID } from "~/lib/utils";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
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
import type { ThreadInfo } from "./artifactsStore";
import {
  contentFromFile,
  folderLabel,
  parseFolderPath,
  type Artifact,
  type ArtifactContent,
} from "./model";

function SmallDialog(props: {
  readonly title: string;
  readonly description: string;
  readonly onClose: () => void;
  readonly onSubmit?: () => void;
  readonly children: ReactNode;
  readonly footer: ReactNode;
}) {
  const body = (
    <>
      <DialogHeader>
        <DialogTitle>{props.title}</DialogTitle>
        <DialogDescription>{props.description}</DialogDescription>
      </DialogHeader>
      <DialogPanel>{props.children}</DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        {props.footer}
      </DialogFooter>
    </>
  );
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup className="max-w-md" showCloseButton={false}>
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

function FolderField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly folders: readonly string[];
}) {
  const listId = useId();
  return (
    <Field label="Folder">
      {(id) => (
        <>
          <Input
            nativeInput
            id={id}
            list={listId}
            value={props.value}
            placeholder="Travel / Florida trip"
            onChange={(event) => props.onChange(event.target.value)}
          />
          <datalist id={listId}>
            {props.folders.map((folder) => (
              <option key={folder} value={folder} />
            ))}
          </datalist>
        </>
      )}
    </Field>
  );
}

export function RenameDialog(props: {
  readonly artifact: Artifact;
  readonly folders: readonly string[];
  readonly onClose: () => void;
  readonly onSave: (change: { title: string; folder: readonly string[] }) => void;
}) {
  const [title, setTitle] = useState(props.artifact.title);
  const [folder, setFolder] = useState(folderLabel(props.artifact.folder));
  return (
    <SmallDialog
      title="Rename or move"
      description="Threads that attached it keep it. Sample preview: the change stays in memory."
      onClose={props.onClose}
      onSubmit={() => {
        if (title.trim()) props.onSave({ title: title.trim(), folder: parseFolderPath(folder) });
      }}
      footer={
        <Button type="submit" disabled={!title.trim()}>
          Save
        </Button>
      }
    >
      <Field label="Title">
        {(id) => (
          <Input
            nativeInput
            id={id}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </Field>
      <FolderField value={folder} onChange={setFolder} folders={props.folders} />
    </SmallDialog>
  );
}

const CHOICE_CLASS =
  "flex w-full items-start gap-3 rounded-xl border p-3 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

export function DeleteDialog(props: {
  readonly artifact: Artifact;
  readonly projectName: string;
  /** The thread to offer detaching from, when the artifact is attached to it. */
  readonly detachFrom: ThreadInfo | null;
  readonly attachedTo: readonly ThreadInfo[];
  readonly onClose: () => void;
  readonly onDetach: () => void;
  readonly onDelete: () => void;
}) {
  const others = props.attachedTo.map((thread) => thread.title).join(", ");
  return (
    <SmallDialog
      title={`Delete “${props.artifact.title}”?`}
      description="Detaching takes it off one thread. Deleting takes it out of the project."
      onClose={props.onClose}
      footer={null}
    >
      {props.detachFrom ? (
        <button type="button" className={CHOICE_CLASS} onClick={props.onDetach}>
          <UnlinkIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">
              Detach from {props.detachFrom.title} instead
            </span>
            <span className="text-sm text-muted-foreground">
              Keeps it in {props.projectName}. Other threads keep it too.
            </span>
          </span>
        </button>
      ) : null}
      <button
        type="button"
        className={cn(CHOICE_CLASS, "border-destructive/30 hover:bg-destructive/6")}
        onClick={props.onDelete}
      >
        <Trash2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
        <span className="flex flex-col gap-0.5">
          <span className="text-sm font-medium text-destructive-foreground">
            Delete from {props.projectName}
          </span>
          <span className="text-sm text-muted-foreground">
            Removes it for every thread{others ? ` (${others})` : ""}. Sample preview: nothing on
            disk changes.
          </span>
        </span>
      </button>
    </SmallDialog>
  );
}

export function NewArtifactDialog(props: {
  readonly folders: readonly string[];
  readonly defaultFolder: string;
  readonly thread: ThreadInfo | null;
  readonly onClose: () => void;
  readonly onCreate: (artifact: Artifact, attach: boolean) => void;
}) {
  const [mode, setMode] = useState<"note" | "upload">("note");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [folder, setFolder] = useState(props.defaultFolder);
  const [attach, setAttach] = useState(props.thread !== null);
  const name = title.trim() || (mode === "upload" ? (file?.name ?? "") : "");
  const ready = name.length > 0 && (mode === "note" || file !== null);

  const create = async () => {
    if (!ready) return;
    const content: ArtifactContent =
      mode === "note" || !file
        ? { kind: "markdown", body: `# ${name}\n\n${body.trim()}\n` }
        : await contentFromFile(file);
    const id = randomUUID();
    props.onCreate(
      {
        id,
        title: name,
        folder: parseFolderPath(folder),
        summary: mode === "note" ? body.trim().split("\n")[0]! : `Uploaded ${file?.name}`,
        versions: [
          {
            id: `${id}-v1`,
            author: "You",
            at: new Date().toISOString(),
            summary: mode === "note" ? "Created" : "Uploaded",
            content,
          },
        ],
      },
      attach,
    );
  };

  return (
    <SmallDialog
      title="New or upload"
      description="Sample preview: it lives in memory until the page reloads."
      onClose={props.onClose}
      onSubmit={() => void create()}
      footer={
        <Button type="submit" disabled={!ready}>
          {mode === "note" ? "Create note" : "Upload"}
        </Button>
      }
    >
      <ToggleGroup
        className="w-full"
        aria-label="What to add"
        value={[mode]}
        onValueChange={(value) => {
          const [next] = value;
          if (next === "note" || next === "upload") setMode(next);
        }}
      >
        <Toggle value="note" className="flex-1">
          Write a note
        </Toggle>
        <Toggle value="upload" className="flex-1">
          Upload a file
        </Toggle>
      </ToggleGroup>
      {mode === "upload" ? (
        <Field label="File">
          {(id) => (
            <Input
              nativeInput
              id={id}
              type="file"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
          )}
        </Field>
      ) : null}
      <Field label="Title">
        {(id) => (
          <Input
            nativeInput
            id={id}
            value={title}
            placeholder={mode === "upload" ? (file?.name ?? "Uses the file name") : "Grocery list"}
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </Field>
      {mode === "note" ? (
        <Field label="Note">
          {(id) => (
            <Textarea
              id={id}
              value={body}
              rows={5}
              placeholder={"- [ ] Milk\n- [ ] Eggs"}
              onChange={(event) => setBody(event.target.value)}
            />
          )}
        </Field>
      ) : null}
      <FolderField value={folder} onChange={setFolder} folders={props.folders} />
      {props.thread ? (
        <Label>
          <Checkbox checked={attach} onCheckedChange={(checked) => setAttach(checked)} />
          Attach to {props.thread.title}
        </Label>
      ) : null}
    </SmallDialog>
  );
}
