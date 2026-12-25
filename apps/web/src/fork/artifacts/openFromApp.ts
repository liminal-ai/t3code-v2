import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import {
  readThreadShell,
  readThreadShells,
  useProject,
  useQuietThreadShell,
} from "~/state/entities";
import { openArtifacts, type ProjectInfo, type ThreadInfo } from "./artifactsStore";

type ShellPlace = Pick<EnvironmentThreadShell, "environmentId" | "projectId">;

export function projectInfo(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  name: string,
): ProjectInfo {
  return { key: scopedProjectKey(scopeProjectRef(environmentId, projectId)), name };
}

export function threadInfo(
  shell: Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">,
): ThreadInfo {
  return {
    key: scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)),
    title: shell.title,
  };
}

function threadsWhere(belongs: (shell: ShellPlace) => boolean): readonly ThreadInfo[] {
  return readThreadShells().filter(belongs).map(threadInfo);
}

function projectThreadsOf(thread: ShellPlace): readonly ThreadInfo[] {
  return threadsWhere(
    (shell) => shell.environmentId === thread.environmentId && shell.projectId === thread.projectId,
  );
}

export function openThreadArtifacts(thread: EnvironmentThreadShell, project: ProjectInfo): void {
  openArtifacts({ project, thread: threadInfo(thread), projectThreads: projectThreadsOf(thread) });
}

/** The thread a view shows and the project library its artifact links open in. */
export interface ArtifactsHome {
  readonly project: ProjectInfo;
  readonly thread: ThreadInfo;
  /** Read when the library opens, so it can show which threads share an artifact. */
  readonly readProjectThreads: () => readonly ThreadInfo[];
}

/** A scratch project has no library, so its threads have no home. */
export function useThreadArtifactsHome(threadRef: ScopedThreadRef | null): ArtifactsHome | null {
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  if (!thread || !project || project.isScratch) return null;
  return {
    project: projectInfo(project.environmentId, project.id, project.title),
    thread: threadInfo(thread),
    readProjectThreads: () => projectThreadsOf(thread),
  };
}

/** Opens a sidebar project's library, keeping the open thread when it belongs to the project. */
export function openGroupArtifacts(
  group: SidebarProjectSnapshot,
  activeThreadRef: ScopedThreadRef | null,
): void {
  const inGroup = (shell: ShellPlace) =>
    group.memberProjectRefs.some(
      (ref) => ref.environmentId === shell.environmentId && ref.projectId === shell.projectId,
    );
  const active = activeThreadRef ? readThreadShell(activeThreadRef) : null;
  const thread = active && inGroup(active) ? active : null;
  const home = thread ?? { environmentId: group.environmentId, projectId: group.id };
  openArtifacts({
    project: projectInfo(home.environmentId, home.projectId, group.displayName),
    thread: thread ? threadInfo(thread) : null,
    projectThreads: threadsWhere(inGroup),
    tab: "project",
  });
}
