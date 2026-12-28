/**
 * Boat threads on the server. The thread, its agent and its worktree stay here; its box runs the
 * heavy work. T3 stores only a small binding on the thread (`fork_settings`), and reads the box
 * itself from `lim-boat` each time. Nothing here falls back to this machine, and nothing deletes a
 * box: `finish` returns its results and stops it, or refuses.
 */
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOAT_NEVER_STARTED,
  type BoatActionResult,
  type BoatAvailability,
  type BoatBinding,
  BoatError,
  type BoatProjectPreflight,
  type BoatStatus,
  type BoatThreadView,
  NOT_A_BOAT_THREAD,
} from "@t3tools/contracts/fork/boat";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { ForkSettingsStore } from "../ForkSettings.ts";
import * as BoatCli from "./BoatCli.ts";
import { boatGuidance } from "./BoatGuidance.ts";

export class BoatService extends Context.Service<
  BoatService,
  {
    readonly availability: Effect.Effect<BoatAvailability>;
    /** Whether a new thread of the project can run on Boat, and the templates it can pick. */
    readonly preflightProject: (
      projectId: ProjectId,
    ) => Effect.Effect<BoatProjectPreflight, BoatError>;
    /**
     * The thread's binding, or that of the Boat thread whose box serves the worktree it
     * works in: a box belongs to a worktree, so no thread there may run its commands here.
     */
    readonly binding: (threadId: ThreadId) => Effect.Effect<BoatBinding | undefined, BoatError>;
    /** Marks a thread as a Boat thread, before it has a box. A second call keeps what is there. */
    readonly bind: (
      threadId: ThreadId,
      choice: { readonly templateId?: string | undefined },
    ) => Effect.Effect<void, BoatError>;
    /**
     * Gets the thread's box running: creates it once with the chosen template, and from then on only
     * wakes it, retries its setup or reconnects. Refuses once that box was deleted, because another
     * start would create and bill a new one.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly worktreePath: string;
      readonly onNote?: (line: string) => Effect.Effect<void>;
    }) => Effect.Effect<BoatStatus, BoatError>;
    readonly threadView: (threadId: ThreadId) => Effect.Effect<BoatThreadView, BoatError>;
    readonly startBox: (threadId: ThreadId) => Effect.Effect<BoatActionResult, BoatError>;
    readonly extendBox: (
      threadId: ThreadId,
      hours: number,
    ) => Effect.Effect<BoatActionResult, BoatError>;
    readonly bringBack: (threadId: ThreadId) => Effect.Effect<BoatActionResult, BoatError>;
    readonly finishBox: (threadId: ThreadId) => Effect.Effect<BoatActionResult, BoatError>;
    /** The agent's standing instructions on a Boat thread. Fails before the thread has had a box. */
    readonly turnGuidance: (threadId: ThreadId) => Effect.Effect<string | undefined, BoatError>;
    /** Why this worktree must stay: a Boat thread's box still holds its work, or may. */
    readonly worktreeHold: (worktreePath: string) => Effect.Effect<string | null>;
    /** Why no thread may leave this worktree: its box would stay behind, with nobody to see it. */
    readonly moveHold: (worktreePath: string) => Effect.Effect<string | null>;
    /**
     * Ends a Boat thread that has left its worktree, so it is not told of the old box elsewhere. A
     * cancelled launch leaves its worktree too, and its retry still needs the choice of Boat, so
     * `keepUnstarted` spares a thread that never had a box.
     */
    readonly unbind: (
      threadId: ThreadId,
      options: { readonly keepUnstarted: boolean },
    ) => Effect.Effect<void, BoatError>;
  }
>()("t3/fork/boat/BoatService") {}

const refusal = (reason: BoatError["reason"], message: string) =>
  new BoatError({ reason, message, exitCode: null });

const make = Effect.gen(function* () {
  const cli = yield* BoatCli.BoatCli;
  const store = yield* ForkSettingsStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // `lim-boat` locks the checkout too; this keeps T3's read of the box and its next step together.
  const boxes = yield* KeyedLock.make<ThreadId>();
  const starting = new Set<ThreadId>();

  const owner = (threadId: ThreadId) => ({ scope: "thread", id: threadId }) as const;
  const storeFailure = (cause: { readonly message: string }) => refusal("store", cause.message);

  const stored = Effect.fnUntraced(function* (threadId: ThreadId) {
    return (yield* store.read(owner(threadId)).pipe(Effect.mapError(storeFailure))).boat;
  });
  const save = (threadId: ThreadId, boat: BoatBinding) =>
    store.write(owner(threadId), { boat }).pipe(Effect.mapError(storeFailure));

  /** Every Boat thread with a worktree, deleted ones too: their box outlives them. */
  const bindings = sql<{ readonly threadId: string; readonly worktreePath: string }>`
    SELECT thread_id AS "threadId", worktree_path AS "worktreePath" FROM (
      SELECT t.thread_id, CASE WHEN json_valid(t.payload_json)
        THEN json_extract(t.payload_json, '$.worktreePath') END AS worktree_path
      FROM fork_settings f
      JOIN orchestration_v2_projection_threads t ON t.thread_id = f.owner_id
      WHERE f.scope = 'thread' AND json_extract(f.settings_json, '$.boat.enabled') = 1
    ) WHERE worktree_path IS NOT NULL
  `.pipe(
    Effect.map((rows) => rows.map((row) => ({ ...row, threadId: ThreadId.make(row.threadId) }))),
    Effect.mapError(storeFailure),
  );

  const recordedWorktree = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ readonly worktreePath: string | null }>`
      SELECT json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `.pipe(Effect.mapError(storeFailure));
    return row?.worktreePath ?? null;
  });

  /** Side chats and subagents live inside another thread, so they keep no box in view. */
  const isLastInWorktree = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [row] = yield* sql<{ readonly others: number }>`
      SELECT COUNT(other.thread_id) AS "others"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_threads other
        ON other.thread_id <> t.thread_id
        AND other.archived_at IS NULL AND other.deleted_at IS NULL
        AND CASE WHEN json_valid(other.payload_json) THEN
          json_extract(other.payload_json, '$.worktreePath') = json_extract(t.payload_json, '$.worktreePath')
          AND json_extract(other.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
          AND json_extract(other.payload_json, '$.lineage.sideChat') IS NOT 1
        END
      WHERE t.thread_id = ${threadId} AND t.archived_at IS NULL AND t.deleted_at IS NULL
      GROUP BY t.thread_id
    `.pipe(Effect.mapError(storeFailure));
    return row?.others === 0;
  });

  /** The Boat thread that holds this thread's box, itself or the one it shares a worktree with. */
  const resolve = Effect.fnUntraced(function* (threadId: ThreadId) {
    const own = yield* stored(threadId);
    if (own !== undefined) return { boatThreadId: threadId, bound: own };
    const others = yield* bindings;
    if (others.length === 0) return undefined;
    const worktreePath = yield* recordedWorktree(threadId);
    for (const other of others) {
      if (other.worktreePath !== worktreePath) continue;
      const bound = yield* stored(other.threadId);
      // Where no box was ever made, the worktree is an ordinary one to every thread but that.
      if (bound?.boxId !== undefined) return { boatThreadId: other.threadId, bound };
    }
    return undefined;
  });

  const requireBoat = Effect.fnUntraced(function* (threadId: ThreadId) {
    const resolved = yield* resolve(threadId);
    return (
      resolved ??
      (yield* refusal("not-a-boat-thread", "This thread does not run its commands on Boat."))
    );
  });

  /** Remembers the box a live status names. A box that is gone stays named, so none replaces it. */
  const noteBox = Effect.fnUntraced(function* (threadId: ThreadId, { box }: BoatStatus) {
    const { bound } = yield* requireBoat(threadId);
    if (box === null || box === bound.boxId) return bound;
    const next = { ...bound, boxId: box };
    yield* save(threadId, next);
    return next;
  });

  const worktreeOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const worktreePath = yield* recordedWorktree(threadId);
    if (
      worktreePath === null ||
      !(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return yield* refusal(
        "no-worktree",
        "This thread has no worktree for a Boat box to work on.",
      );
    }
    return worktreePath;
  });

  const startLocked: BoatService["Service"]["start"] = Effect.fn("BoatService.start")(function* ({
    threadId,
    worktreePath,
    onNote,
  }) {
    const checkout = { threadId, worktreePath };
    const { bound } = yield* requireBoat(threadId);
    const before = yield* cli.status(checkout);
    if (before.box === null && bound.boxId !== undefined) {
      return yield* refusal(
        "box-gone",
        "This thread's Boat box was deleted. T3 does not start another by itself, because that would create and bill a new box. Ask the agent to run `lim-boat start` if you want one.",
      );
    }
    const status = yield* cli
      .start(checkout, {
        // The box keeps the template it was made with, so only the start that makes it names one.
        templateId: before.box === null ? bound.templateId : undefined,
        onNote,
      })
      .pipe(
        // A failed setup keeps the box, and a stopped start may have made one.
        Effect.tapError(() =>
          cli.status(checkout).pipe(
            Effect.flatMap((after) => noteBox(threadId, after)),
            Effect.ignore,
          ),
        ),
      );
    yield* noteBox(threadId, status);
    return status;
  });
  const start: BoatService["Service"]["start"] = (input) =>
    boxes.withLock(
      input.threadId,
      Effect.acquireUseRelease(
        Effect.sync(() => starting.add(input.threadId)),
        () => startLocked(input),
        () => Effect.sync(() => starting.delete(input.threadId)),
      ),
    );

  const threadView = Effect.fn("BoatService.threadView")(function* (threadId: ThreadId) {
    const resolved = yield* resolve(threadId);
    if (resolved === undefined) return NOT_A_BOAT_THREAD;
    const { boatThreadId, bound } = resolved;
    const lastInWorktree = yield* isLastInWorktree(threadId);
    return yield* Effect.gen(function* () {
      const worktreePath = yield* worktreeOf(boatThreadId);
      const status = yield* cli.status({ threadId: boatThreadId, worktreePath });
      return { binding: yield* noteBox(boatThreadId, status), status, statusError: null };
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ binding: bound, status: null, statusError: error.message }),
      ),
      Effect.map((read) => ({
        ...read,
        // A box in the making is not listed yet, and must not read as one that never started.
        starting: starting.has(boatThreadId),
        shared: boatThreadId !== threadId,
        lastInWorktree,
      })),
    );
  });

  const act = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: (checkout: BoatCli.BoatCheckout) => Effect.Effect<string, BoatError>,
  ) {
    const { boatThreadId } = yield* requireBoat(threadId);
    const worktreePath = yield* worktreeOf(boatThreadId);
    const output = yield* boxes.withLock(
      boatThreadId,
      run({ threadId: boatThreadId, worktreePath }),
    );
    return { output, view: yield* threadView(threadId) } satisfies BoatActionResult;
  });

  /** The box of a Boat thread whose checkout `matches` this folder, or null when there is none. */
  const heldBox = Effect.fnUntraced(function* (
    folder: string,
    matches: (checkout: string, root: string) => boolean,
  ) {
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
    const bound = yield* bindings;
    if (bound.length === 0) return null;
    const root = yield* realPath(folder);
    for (const { threadId, worktreePath: recorded } of bound) {
      const checkout = yield* realPath(recorded);
      if (!matches(checkout, root)) continue;
      if (!(yield* fileSystem.exists(checkout))) continue;
      if (starting.has(threadId)) return "starting" as const;
      const { box, state } = yield* cli.status({ threadId, worktreePath: checkout });
      if (box !== null) return { box, stopped: state === "stopped" || state === "stopping" };
    }
    return null;
  });

  return BoatService.of({
    availability: Effect.map(cli.installed, (installed) => ({ installed })),
    preflightProject: Effect.fn("BoatService.preflightProject")(function* (projectId) {
      const project = Option.getOrUndefined(
        yield* projects.get(projectId).pipe(Effect.mapError(storeFailure)),
      );
      if (project === undefined) return yield* refusal("failed", "This project no longer exists.");
      return yield* cli
        .preflight(project.workspaceRoot)
        .pipe(Effect.catch((error) => Effect.succeed({ refused: error.message, templates: [] })));
    }),
    binding: Effect.fn("BoatService.binding")(function* (threadId) {
      return (yield* resolve(threadId))?.bound;
    }),
    bind: Effect.fn("BoatService.bind")(function* (threadId, { templateId }) {
      if ((yield* stored(threadId)) !== undefined) return;
      yield* save(threadId, { enabled: true, ...(templateId === undefined ? {} : { templateId }) });
    }),
    start,
    threadView,
    startBox: Effect.fn("BoatService.startBox")(function* (threadId) {
      const { boatThreadId } = yield* requireBoat(threadId);
      yield* start({ threadId: boatThreadId, worktreePath: yield* worktreeOf(boatThreadId) });
      return { output: "", view: yield* threadView(threadId) };
    }),
    extendBox: Effect.fn("BoatService.extendBox")((threadId, hours) =>
      act(threadId, (checkout) => cli.extend(checkout, hours)),
    ),
    bringBack: Effect.fn("BoatService.bringBack")((threadId) => act(threadId, cli.back)),
    finishBox: Effect.fn("BoatService.finishBox")((threadId) => act(threadId, cli.finish)),
    turnGuidance: Effect.fn("BoatService.turnGuidance")(function* (threadId) {
      const bound = (yield* resolve(threadId))?.bound;
      if (bound === undefined) return undefined;
      if (bound.boxId === undefined) return yield* refusal("no-box", BOAT_NEVER_STARTED);
      return boatGuidance({ binding: bound, ...(yield* cli.paths) });
    }),
    worktreeHold: Effect.fn("BoatService.worktreeHold")(
      function* (worktreePath) {
        const held = yield* heldBox(worktreePath, (checkout, root) =>
          isWithinRoot(path, checkout, root),
        );
        if (held === null) return null;
        if (held === "starting") return "Its Boat box is starting.";
        // Boxes also stop by themselves, so a stopped one can still hold results.
        return held.stopped
          ? `Boat box ${held.box} of this worktree is stopped with its disk kept, and may still hold results that were not returned here. To get them, run \`lim-boat start\` and then \`lim-boat finish\` in the worktree. Once you need nothing from the box, \`lim-boat finish --discard\` there deletes it for good, and the worktree can go.`
          : `Boat box ${held.box} is running for this worktree. Run \`lim-boat finish\` in the worktree to return the box's results and stop it. Once you need nothing from the box, \`lim-boat finish --discard\` there deletes it for good, and the worktree can go.`;
      },
      Effect.catch((cause) =>
        Effect.succeed(
          `Its Boat box could not be checked, so the worktree stays: ${cause.message}`,
        ),
      ),
    ),
    moveHold: Effect.fn("BoatService.moveHold")(
      function* (worktreePath) {
        const held = yield* heldBox(worktreePath, (checkout, root) => checkout === root);
        if (held === null) return null;
        if (held === "starting") return "This thread cannot move while its Boat box is starting.";
        return `This thread cannot move, because Boat box ${held.box} belongs to its current worktree and may still hold results. ${
          held.stopped ? "Run `lim-boat start` and then `lim-boat finish`" : "Run `lim-boat finish`"
        } in the worktree to get them. Once no thread needs the box, \`lim-boat finish --discard\` there deletes it for good, and the thread can move.`;
      },
      Effect.catch((cause) =>
        Effect.succeed(
          `This thread cannot move, because T3 could not check its worktree for a Boat box: ${cause.message}`,
        ),
      ),
    ),
    unbind: Effect.fn("BoatService.unbind")(function* (threadId, { keepUnstarted }) {
      const bound = yield* stored(threadId);
      if (bound === undefined || (keepUnstarted && bound.boxId === undefined)) return;
      yield* store.remove(owner(threadId), "boat").pipe(Effect.mapError(storeFailure));
    }),
  });
});

export const layer = Layer.effect(BoatService, make);
