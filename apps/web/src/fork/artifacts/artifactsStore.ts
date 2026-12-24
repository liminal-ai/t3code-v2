/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { create } from "zustand";

import type { Artifact, ArtifactVersion } from "./model";
import { sampleLibrary, samplePeerThreads, seededAttachments, slug } from "./sampleData";

export interface ProjectInfo {
  readonly key: string;
  readonly name: string;
}

export interface ThreadInfo {
  readonly key: string;
  readonly title: string;
}

export type ArtifactsTab = "thread" | "project";

export interface ArtifactsTarget {
  readonly project: ProjectInfo;
  /** The thread the library opened from, when it belongs to the project. */
  readonly thread: ThreadInfo | null;
  readonly tab: ArtifactsTab;
}

interface KnownThread {
  readonly title: string;
  readonly projectKey: string;
}

export interface ArtifactsData {
  readonly libraries: Readonly<Record<string, readonly Artifact[]>>;
  /** Artifact ids each thread has attached, in the order they were attached. */
  readonly attachments: Readonly<Record<string, readonly string[]>>;
  readonly threads: Readonly<Record<string, KnownThread>>;
  /** The artifact last shown in each project, so reopening returns to it. */
  readonly selection: Readonly<Record<string, string>>;
}

interface ArtifactsState extends ArtifactsData {
  readonly open: boolean;
  /** Changes on every open, so the workspace starts fresh. */
  readonly session: number;
  readonly target: ArtifactsTarget | null;
}

const EMPTY_DATA: ArtifactsData = { libraries: {}, attachments: {}, threads: {}, selection: {} };

/**
 * Stage 0 keeps every library in memory, seeded from sample data the first time a project opens.
 * Nothing here reaches the server or survives a reload.
 */
export const useArtifactsStore = create<ArtifactsState>(() => ({
  ...EMPTY_DATA,
  open: false,
  session: 0,
  target: null,
}));

const SAMPLE_THREAD_PREFIX = "sample:";

export function attachedIds(
  data: ArtifactsData,
  project: ProjectInfo,
  thread: ThreadInfo,
): readonly string[] {
  const explicit = data.attachments[thread.key];
  if (explicit) return explicit;
  const seeded = seededAttachments(project.name, thread.title);
  const library = data.libraries[project.key];
  return library ? seeded.filter((id) => library.some((artifact) => artifact.id === id)) : seeded;
}

function seedProject(
  data: ArtifactsData,
  project: ProjectInfo,
  projectThreads: readonly ThreadInfo[],
  nowMs: number,
): ArtifactsData {
  const isNew = data.libraries[project.key] === undefined;
  const libraries = isNew
    ? { ...data.libraries, [project.key]: sampleLibrary(project.name, nowMs) }
    : data.libraries;
  const titles = new Set(projectThreads.map((thread) => thread.title.toLowerCase()));
  const peers = isNew
    ? samplePeerThreads(project.name)
        .filter((title) => !titles.has(title.toLowerCase()))
        .map((title) => ({ key: `${SAMPLE_THREAD_PREFIX}${project.key}:${slug(title)}`, title }))
    : [];
  const seeded: ArtifactsData = { ...data, libraries };
  const attachments = { ...data.attachments };
  const threads = { ...data.threads };
  for (const thread of [...projectThreads, ...peers]) {
    threads[thread.key] = { title: thread.title, projectKey: project.key };
    attachments[thread.key] = attachedIds(seeded, project, thread);
  }
  return { ...seeded, attachments, threads };
}

export function attachedThreads(
  data: Pick<ArtifactsData, "attachments" | "threads">,
  projectKey: string,
  artifactId: string,
): readonly ThreadInfo[] {
  return Object.entries(data.attachments).flatMap(([key, ids]) => {
    const thread = data.threads[key];
    return thread?.projectKey === projectKey && ids.includes(artifactId)
      ? [{ key, title: thread.title }]
      : [];
  });
}

export function useAttachedCount(project: ProjectInfo | null, thread: ThreadInfo | null): number {
  return useArtifactsStore((state) =>
    project && thread ? attachedIds(state, project, thread).length : 0,
  );
}

export interface OpenArtifactsInput {
  readonly project: ProjectInfo;
  readonly thread: ThreadInfo | null;
  /** The project's threads, so the library can show where each artifact is attached. */
  readonly projectThreads: readonly ThreadInfo[];
  /** Defaults to the thread's attachments when it has any, else the whole project. */
  readonly tab?: ArtifactsTab;
}

export function openArtifacts(input: OpenArtifactsInput): void {
  const threads = input.thread ? [...input.projectThreads, input.thread] : input.projectThreads;
  useArtifactsStore.setState((state) => {
    const data = seedProject(state, input.project, threads, Date.now());
    const attached = input.thread ? (data.attachments[input.thread.key]?.length ?? 0) : 0;
    return {
      ...data,
      open: true,
      session: state.session + 1,
      target: {
        project: input.project,
        thread: input.thread,
        tab: input.tab ?? (attached > 0 ? "thread" : "project"),
      },
    };
  });
}

export function closeArtifacts(): void {
  useArtifactsStore.setState({ open: false });
}

export function resetSampleData(): void {
  useArtifactsStore.setState((state) => {
    if (!state.target) return { ...EMPTY_DATA };
    const { project } = state.target;
    const projectThreads = Object.entries(state.threads).flatMap(([key, thread]) =>
      thread.projectKey === project.key && !key.startsWith(SAMPLE_THREAD_PREFIX)
        ? [{ key, title: thread.title }]
        : [],
    );
    return seedProject(EMPTY_DATA, project, projectThreads, Date.now());
  });
}

export function rememberSelection(projectKey: string, artifactId: string): void {
  useArtifactsStore.setState((state) => ({
    selection: { ...state.selection, [projectKey]: artifactId },
  }));
}

export function attachArtifact(threadKey: string, artifactId: string, index?: number): void {
  useArtifactsStore.setState((state) => {
    const ids = (state.attachments[threadKey] ?? []).filter((id) => id !== artifactId);
    return {
      attachments: {
        ...state.attachments,
        [threadKey]: ids.toSpliced(index ?? ids.length, 0, artifactId),
      },
    };
  });
}

/** Returns where the artifact sat in the thread's list, so an undo can put it back. */
export function detachArtifact(threadKey: string, artifactId: string): number {
  const ids = useArtifactsStore.getState().attachments[threadKey] ?? [];
  useArtifactsStore.setState((state) => ({
    attachments: { ...state.attachments, [threadKey]: ids.filter((id) => id !== artifactId) },
  }));
  return ids.indexOf(artifactId);
}

function updateLibrary(
  projectKey: string,
  update: (library: readonly Artifact[]) => readonly Artifact[],
): void {
  useArtifactsStore.setState((state) => ({
    libraries: { ...state.libraries, [projectKey]: update(state.libraries[projectKey] ?? []) },
  }));
}

function updateArtifact(
  projectKey: string,
  artifactId: string,
  update: (artifact: Artifact) => Artifact,
): void {
  updateLibrary(projectKey, (library) =>
    library.map((artifact) => (artifact.id === artifactId ? update(artifact) : artifact)),
  );
}

/** Removes the artifact from the project and from every thread that attached it. */
export function deleteArtifact(projectKey: string, artifactId: string): void {
  updateLibrary(projectKey, (library) => library.filter((artifact) => artifact.id !== artifactId));
  useArtifactsStore.setState((state) => ({
    attachments: Object.fromEntries(
      Object.entries(state.attachments).map(([key, ids]) => [
        key,
        state.threads[key]?.projectKey === projectKey ? ids.filter((id) => id !== artifactId) : ids,
      ]),
    ),
  }));
}

export function renameArtifact(
  projectKey: string,
  artifactId: string,
  change: { readonly title: string; readonly folder: readonly string[] },
): void {
  updateArtifact(projectKey, artifactId, (artifact) => ({ ...artifact, ...change }));
}

export function setArtifactTaskChecked(
  projectKey: string,
  artifactId: string,
  markerOffset: number,
  checked: boolean,
): void {
  updateArtifact(projectKey, artifactId, (artifact) => {
    const [current, ...older] = artifact.versions;
    if (current.content.kind !== "markdown") return artifact;
    const body = setMarkdownTaskChecked(current.content.body, markerOffset, checked);
    return {
      ...artifact,
      versions: [{ ...current, content: { kind: "markdown", body } }, ...older],
    };
  });
}

/** Restoring adds a version on top, the way a commit would, so nothing is lost. */
export function restoreVersion(projectKey: string, artifactId: string, versionId: string): void {
  updateArtifact(projectKey, artifactId, (artifact) => {
    const index = artifact.versions.findIndex((version) => version.id === versionId);
    const restored = artifact.versions[index];
    if (!restored || index === 0) return artifact;
    const number = artifact.versions.length - index;
    const version: ArtifactVersion = {
      id: `${artifact.id}-v${artifact.versions.length + 1}`,
      author: "You",
      at: new Date().toISOString(),
      summary: `Restored version ${number}`,
      content: restored.content,
    };
    return { ...artifact, versions: [version, ...artifact.versions] };
  });
}

export function addArtifact(projectKey: string, artifact: Artifact, attachTo: string | null): void {
  updateLibrary(projectKey, (library) => [...library, artifact]);
  if (attachTo) attachArtifact(attachTo, artifact.id);
}
