/**
 * Stops a file rewind from going back past a Change directory. T3 keeps one set of snapshots for a
 * thread, whatever folder each turn ran in, so the old folder's files would land in the new one.
 */
import type { NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class MovedThreadError extends Schema.TaggedError<MovedThreadError>()(
  "MovedThreadError",
  {},
) {
  override get message(): string {
    return "Nothing was rewound. This thread changed directory, and T3 can't show that the turn you chose ran in the folder it uses now. Restoring its files could overwrite work there. Rewind the conversation without restoring files, or go back to a turn made after the change.";
  }
}

/**
 * Fails unless the turn that took a snapshot started after the thread last changed directory. Both
 * places are in the event log's sequence. A command's receipt and a run's `running` events outlive
 * the pruning of the log, and no move is accepted while a turn is unfinished or being captured.
 */
export const refuseRewindPastMove = Effect.fn("fork.refuseRewindPastMove")(function* (input: {
  readonly threadId: ThreadId;
  /** The root node of the turn that took the snapshot, also for the baseline before it. */
  readonly snapshotNodeId: NodeId;
}) {
  const { threadId, snapshotNodeId } = input;
  const sql = yield* SqlClient.SqlClient;
  const [moved] = yield* sql<{ readonly sequence: number | null }>`
    SELECT MAX(result_sequence) AS sequence
    FROM orchestration_command_receipts
    WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
      AND command_type = 'thread.workspace.move' AND status = 'accepted'
  `;
  const lastMove = moved?.sequence ?? null;
  if (lastMove === null) return;
  const [started] = yield* sql<{ readonly sequence: number | null }>`
    SELECT MIN(sequence) AS sequence
    FROM orchestration_events
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      AND event_type = 'run.updated' AND stream_id = ${threadId}
      AND json_extract(payload_json, '$.status') = 'running'
      AND json_extract(payload_json, '$.rootNodeId') = ${snapshotNodeId}
  `;
  const firstStart = started?.sequence ?? null;
  // Without a recorded start nothing shows where the turn ran.
  if (firstStart === null || firstStart < lastMove) return yield* new MovedThreadError();
});
