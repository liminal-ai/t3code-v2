import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { readThreadShell, readThreadShells } from "~/state/entities";
import { openArtifacts, type ProjectInfo, type ThreadInfo } from "./artifactsStore";

type ThreadPlace = Pick<EnvironmentThreadShell, "environmentId" | "projectId">;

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

function threadsWhere(belongs: (shell: ThreadPlace) => boolean): readonly ThreadInfo[] {
  return readThreadShells().filter(belongs).map(threadInfo);
}

export function openThreadArtifacts(thread: EnvironmentThreadShell, project: ProjectInfo): void {
  openArtifacts({
    project,
    thread: threadInfo(thread),
    projectThreads: threadsWhere(
      (shell) =>
        shell.environmentId === thread.environmentId && shell.projectId === thread.projectId,
    ),
  });
}

/** Opens a sidebar project's library, keeping the open thread when it belongs to the project. */
export function openGroupArtifacts(
  group: SidebarProjectSnapshot,
  activeThreadRef: ScopedThreadRef | null,
): void {
  const inGroup = (shell: ThreadPlace) =>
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
