/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { cn } from "~/lib/utils";
import { forkArtifactsEnvironment } from "~/state/forkArtifacts";
import { THREAD_DETAILS_FOOT_ROW_CLASS } from "../threadDetailsFootStyles";
import { openArtifactFromHome, useThreadArtifactsHome, type ArtifactsHome } from "./ArtifactsHome";

export function ThreadArtifactsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly className?: string;
}) {
  const home = useThreadArtifactsHome(scopeThreadRef(props.environmentId, props.threadId));
  return home ? <ArtifactsFootRow home={home} className={props.className} /> : null;
}

export function ArtifactsFootRow(props: {
  readonly home: ArtifactsHome;
  readonly className?: string | undefined;
}) {
  const library = useAtomValue(
    forkArtifactsEnvironment.library(props.home.environmentId, props.home.projectId),
  );
  const count = Option.getOrNull(AsyncResult.value(library))?.totalCount ?? 0;
  return (
    <button
      type="button"
      className={cn(
        THREAD_DETAILS_FOOT_ROW_CLASS,
        "cursor-pointer text-start outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]",
        props.className,
      )}
      data-testid="thread-details-artifacts-row"
      aria-label={count > 0 ? `Artifacts, ${count} in ${props.home.projectName}` : "Artifacts"}
      onClick={() => openArtifactFromHome(props.home, null)}
    >
      <span className="min-w-0 truncate text-muted-foreground">Artifacts</span>
      {count > 0 ? <span className="shrink-0 text-foreground tabular-nums">{count}</span> : null}
    </button>
  );
}
