import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

import { useProject, useQuietThreadShell } from "~/state/entities";
import { openArtifacts } from "./artifactsStore";

/** The project library a view's artifact links open in, and the thread closing returns to. */
export interface ArtifactsHome {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string | null;
}

/** Set by views that are not a thread, such as the library itself, for the links they show. */
export const ArtifactsHomeContext = createContext<ArtifactsHome | null>(null);

/** A scratch project has no library, so its threads have no home. */
export function useThreadArtifactsHome(threadRef: ScopedThreadRef | null): ArtifactsHome | null {
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  if (!thread || !project || project.isScratch) return null;
  return {
    environmentId: project.environmentId,
    projectId: project.id,
    projectName: project.title,
    threadId: thread.id,
    threadTitle: thread.title,
  };
}

export function openArtifactFromHome(home: ArtifactsHome, artifactKey: string | null): void {
  openArtifacts({
    ...home,
    artifactKey,
    presentedBy: null,
    openMode: artifactKey === null ? "browse" : "focused",
  });
}
