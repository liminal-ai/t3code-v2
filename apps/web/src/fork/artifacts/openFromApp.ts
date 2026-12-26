import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { readThreadShell } from "~/state/entities";
import { openArtifacts } from "./artifactsStore";

/** Opens a sidebar project's library, over the open thread when it belongs to the project. */
export function openGroupArtifacts(
  group: SidebarProjectSnapshot,
  activeThreadRef: ScopedThreadRef | null,
): void {
  const active = activeThreadRef ? readThreadShell(activeThreadRef) : null;
  const thread =
    active &&
    group.memberProjectRefs.some(
      (ref) => ref.environmentId === active.environmentId && ref.projectId === active.projectId,
    )
      ? active
      : null;
  openArtifacts({
    environmentId: thread?.environmentId ?? group.environmentId,
    projectId: thread?.projectId ?? group.id,
    projectName: group.displayName,
    threadId: thread?.id ?? null,
    threadTitle: thread?.title ?? null,
    artifactKey: null,
    presentedBy: null,
    openMode: "browse",
  });
}
