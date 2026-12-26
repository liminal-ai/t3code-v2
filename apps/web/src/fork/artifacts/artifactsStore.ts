import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { canPresent } from "@t3tools/client-runtime/fork/artifacts-helpers";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ArtifactPresentEvent } from "@t3tools/contracts/fork/artifacts";
import { create } from "zustand";

import { readProject, readThreadShell } from "~/state/entities";

export interface ArtifactsTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  /** The thread the library opened over, which closing returns to. */
  readonly threadId: ThreadId | null;
  readonly threadTitle: string | null;
  /** Opens on this artifact instead of the one the project last showed. */
  readonly artifactKey: string | null;
  /** The agent that put the artifact on screen, when one did rather than the user. */
  readonly presentedBy: string | null;
  readonly openMode?: "focused" | "browse";
}

export function initialLibraryOpen(target: ArtifactsTarget, narrow: boolean): boolean {
  const mode = target.openMode ?? (target.artifactKey === null ? "browse" : "focused");
  return !narrow && mode === "browse";
}

interface ArtifactsState {
  readonly open: boolean;
  /** Changes on every open, so the workspace starts fresh. */
  readonly session: number;
  readonly target: ArtifactsTarget | null;
  /** The thread the user is looking at in the main window, if any. */
  readonly foregroundThread: ScopedThreadRef | null;
  /** The artifact last shown in each project, so reopening returns to it. */
  readonly selection: Readonly<Record<string, string>>;
}

export const useArtifactsStore = create<ArtifactsState>(() => ({
  open: false,
  session: 0,
  target: null,
  foregroundThread: null,
  selection: {},
}));

export function resetArtifactsStore(): void {
  useArtifactsStore.setState({
    open: false,
    target: null,
    foregroundThread: null,
    selection: {},
  });
}

export const projectScope = (environmentId: EnvironmentId, projectId: ProjectId): string =>
  JSON.stringify([environmentId, projectId]);

export function openArtifacts(target: ArtifactsTarget): void {
  useArtifactsStore.setState((state) => ({
    open: true,
    session: state.session + 1,
    target,
  }));
}

export function closeArtifacts(): void {
  useArtifactsStore.setState({ open: false });
}

export function setForegroundThread(thread: ScopedThreadRef | null): void {
  const current = useArtifactsStore.getState().foregroundThread;
  if (current?.environmentId === thread?.environmentId && current?.threadId === thread?.threadId) {
    return;
  }
  useArtifactsStore.setState({ foregroundThread: thread });
}

export function rememberSelection(scope: string, key: string): void {
  useArtifactsStore.setState((state) => ({ selection: { ...state.selection, [scope]: key } }));
}

const pageVisible = () => typeof document === "undefined" || document.visibilityState === "visible";

/**
 * Opens what an agent presents when {@link canPresent} allows; otherwise drops it. Nothing waits
 * for the user to come back, so the link in chat is how they find it later.
 */
export function presentArtifact(
  environmentId: EnvironmentId,
  event: ArtifactPresentEvent,
): boolean {
  if (!canPresent(useArtifactsStore.getState(), environmentId, event, pageVisible())) return false;
  openArtifacts({
    environmentId,
    projectId: event.projectId,
    projectName: readProject(scopeProjectRef(environmentId, event.projectId))?.title ?? "Project",
    threadId: event.threadId,
    threadTitle: readThreadShell(scopeThreadRef(environmentId, event.threadId))?.title ?? null,
    artifactKey: event.artifactKey,
    presentedBy: event.presentedBy.label,
    openMode: "focused",
  });
  return true;
}
