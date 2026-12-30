/**
 * Stops a file rewind from going back past a change of the thread's folder. T3 keeps one set of
 * snapshots for a thread, whatever folder each turn ran in, so the old one's files would land in
 * the new one.
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { CommandReceiptV2 } from "../orchestration-v2/CommandReceiptStore.ts";

export class MovedThreadError extends Schema.TaggedError<MovedThreadError>()(
  "MovedThreadError",
  {},
) {
  override get message(): string {
    return "Nothing was rewound. This thread changed folder, and T3 can't show that the turn you chose ran in the folder it uses now. Restoring its files could overwrite work there. Rewind the conversation without restoring files, or go back to a turn made after the change.";
  }
}

/** Whether events about to be applied give their thread another folder than it has. */
export const changesThreadFolder = Effect.fnUntraced(function* (
  threadId: ThreadId,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  let next: string | null | undefined;
  for (const event of events)
    if (event.type === "thread.metadata-updated" && event.threadId === threadId)
      next = event.payload.worktreePath;
  if (next === undefined) return false;
  const sql = yield* SqlClient.SqlClient;
  const [thread] = yield* sql<{ readonly folder: string | null }>`
    SELECT json_extract(payload_json, '$.worktreePath') AS folder
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
  `;
  return thread !== undefined && thread.folder !== next;
});

/**
 * A receipt of T3's own beside that of a command which changed the thread's folder. A metadata
 * update's receipt does not say what it changed. Change directory's own receipt is enough.
 */
export const folderChangeReceipt = (receipt: CommandReceiptV2): CommandReceiptV2 => ({
  ...receipt,
  commandId: CommandId.make(`command:system:thread-folder-changed:${receipt.commandId}`),
  commandType: "thread.workspace.changed",
});

/**
 * Fails unless every snapshot a rewind would restore is from after the thread's folder last changed.
 * Turns and changes are ordered by the event log's sequence, and both receipts and a run's `running`
 * events outlive the pruning of the log. A turn that ran through a change started before it.
 */
export const refuseRewindPastFolderChange = Effect.fn("fork.refuseRewindPastFolderChange")(
  function* (input: {
    readonly threadId: ThreadId;
    /**
     * The turns the snapshots stand at the end of, 0 for the thread's start. Not the turns their
     * records name: a missing start is recorded anew by every turn, and the first turn in another
     * folder can record the old one's snapshot as its own baseline.
     */
    readonly ordinals: ReadonlyArray<number>;
  }) {
    const { threadId } = input;
    const sql = yield* SqlClient.SqlClient;
    const [changed] = yield* sql<{ readonly sequence: number | null }>`
      SELECT MAX(result_sequence) AS sequence
      FROM orchestration_command_receipts
      WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
        AND command_type IN ('thread.workspace.move', 'thread.workspace.changed')
        AND status = 'accepted'
    `;
    const lastChange = changed?.sequence ?? null;
    if (lastChange === null) return;
    // Turns start in the order of their numbers, so the earliest one speaks for them all. The first
    // turn took the snapshot of the thread's start.
    const earliest = Math.max(1, Math.min(...input.ordinals));
    const [started] = yield* sql<{ readonly sequence: number | null }>`
      SELECT MIN(sequence) AS sequence
      FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND event_type = 'run.updated' AND stream_id = ${threadId}
        AND json_extract(payload_json, '$.status') = 'running'
        AND json_extract(payload_json, '$.id') = (
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND ordinal = ${earliest}
        )
    `;
    const firstStart = started?.sequence ?? null;
    // Without a recorded start nothing shows where the turn ran.
    if (firstStart === null || firstStart < lastChange) return yield* new MovedThreadError();
  },
);
