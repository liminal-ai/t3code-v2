/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { cn } from "../lib/utils";
import { ThreadArtifactsRow } from "./artifacts/ThreadArtifactsRow";
import { ThreadBoatRow } from "./boat/ThreadBoatRow";
import { ThreadAgentRow } from "./ThreadAgentRow";
import { LimbaseCompactionRow } from "./threadSettings/LimbaseCompactionRow";

const RULE_AFTER_SHOWN_BLOCKS = "[div:has([data-thread-details-block]>*)~&]:border-t";

/**
 * The fork's rows at the foot of the thread details card, under the context row.
 * `data-thread-details-fork` keeps them out of the card's density measure, so they never
 * push an upstream section out. Being last, they are the first rows a short card scrolls away.
 */
export function ThreadDetailsFootRows(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isDraft: boolean;
  /** Without the context row to join, the rows take a section of their own. */
  readonly standalone?: boolean;
}) {
  const rows = (
    <div
      className="col-span-3 flex flex-col empty:hidden"
      {...(props.standalone ? {} : { "data-thread-details-fork": "" })}
    >
      {props.isDraft ? null : (
        <>
          <LimbaseCompactionRow environmentId={props.environmentId} threadId={props.threadId} />
          <ThreadBoatRow
            environmentId={props.environmentId}
            threadId={props.threadId}
            className={props.standalone ? "not-first:mt-1.5" : "mt-1.5"}
          />
          <ThreadArtifactsRow
            environmentId={props.environmentId}
            threadId={props.threadId}
            className={props.standalone ? "not-first:mt-1.5" : "mt-1.5"}
          />
        </>
      )}
      {/* Thread status, set a little apart from the context and compaction pair. */}
      <ThreadAgentRow
        environmentId={props.environmentId}
        threadId={props.threadId}
        className={props.standalone ? "not-first:mt-1.5" : "mt-1.5"}
      />
    </div>
  );
  if (!props.standalone) return rows;
  return (
    <section
      aria-label="Thread"
      data-thread-details-fork=""
      className={cn(
        "border-border/65 px-2 pt-2 pb-2.5 has-[>div:empty]:hidden",
        RULE_AFTER_SHOWN_BLOCKS,
      )}
    >
      {rows}
    </section>
  );
}
