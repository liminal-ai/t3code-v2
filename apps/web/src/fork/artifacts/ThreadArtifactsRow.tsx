/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { cn } from "~/lib/utils";
import { useProject, useThreadShell } from "~/state/entities";
import { THREAD_DETAILS_FOOT_ROW_CLASS } from "../threadDetailsFootStyles";
import { useAttachedCount, type ProjectInfo, type ThreadInfo } from "./artifactsStore";
import { openThreadArtifacts, projectInfo, threadInfo } from "./openFromApp";

export function ThreadArtifactsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly className?: string;
}) {
  const thread = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  if (!thread || !project || project.isScratch) return null;
  const target = projectInfo(project.environmentId, project.id, project.title);
  return (
    <ArtifactsFootRow
      project={target}
      thread={threadInfo(thread)}
      className={props.className}
      onOpen={() => openThreadArtifacts(thread, target)}
    />
  );
}

export function ArtifactsFootRow(props: {
  readonly project: ProjectInfo;
  readonly thread: ThreadInfo;
  readonly className?: string | undefined;
  readonly onOpen: () => void;
}) {
  const count = useAttachedCount(props.project, props.thread);
  return (
    <button
      type="button"
      className={cn(
        THREAD_DETAILS_FOOT_ROW_CLASS,
        "cursor-pointer text-start outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]",
        props.className,
      )}
      data-testid="thread-details-artifacts-row"
      onClick={props.onOpen}
    >
      <span className="min-w-0 truncate text-muted-foreground">Artifacts</span>
      <span className={cn("shrink-0", count > 0 ? "text-foreground" : "text-muted-foreground")}>
        {count > 0 ? `${count} attached` : "Library"}
      </span>
    </button>
  );
}
