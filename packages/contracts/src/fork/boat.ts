/**
 * Boat threads: the thread and its worktree stay on this machine, and `lim-boat` runs its installs,
 * builds, tests and servers on a rented VM. Fleet's `lim-boat` CLI is the only Boat client, so
 * these schemas are its JSON plus the small binding T3 keeps for a thread.
 */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { ProjectId, ThreadId } from "../baseSchemas.ts";

/** Passed to `lim-boat start --template`, so it can never read as a flag. */
export const BoatTemplateId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
);

/** On a worktree launch: start the thread's Boat box before its agent. */
export const BoatLaunch = Schema.Struct({
  enabled: Schema.Literal(true),
  templateId: Schema.optional(BoatTemplateId),
});
export type BoatLaunch = typeof BoatLaunch.Type;

/** What T3 stores for a Boat thread. The box's state always comes live from `lim-boat status`. */
export const BoatBinding = Schema.Struct({
  enabled: Schema.Literal(true),
  templateId: Schema.optionalKey(BoatTemplateId),
  /** The last box `lim-boat` reported for the thread's worktree. */
  boxId: Schema.optionalKey(Schema.String),
});
export type BoatBinding = typeof BoatBinding.Type;

/** How far `lim-boat` last saw the box's template setup get. Null without a template. */
export const BoatSetupState = Schema.Literals(["done", "running", "failed"]);
export type BoatSetupState = typeof BoatSetupState.Type;

/** `lim-boat status` and `lim-boat start` print this. Every box field is null without a box. */
export const BoatStatus = Schema.Struct({
  box: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  stopsAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** `commit` is this worktree's own at that sync, not what the box has checked out. */
  lastSync: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ at: Schema.String, commit: Schema.String })),
  ),
  /**
   * Why this repo or kind of checkout may not go to Boat. `start` still refuses, with exit 119, a
   * checkout it is null for when a file there looks like a secret.
   */
  refused: Schema.optionalKey(Schema.NullOr(Schema.String)),
  template: Schema.optionalKey(Schema.NullOr(Schema.String)),
  size: Schema.optionalKey(Schema.NullOr(Schema.String)),
  setup: Schema.optionalKey(Schema.NullOr(BoatSetupState)),
});
export type BoatStatus = typeof BoatStatus.Type;

export const BoatTemplate = Schema.Struct({
  id: BoatTemplateId,
  /** What people read. The id is what T3 stores and passes on. */
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  size: Schema.optionalKey(Schema.NullOr(Schema.String)),
  default: Schema.optionalKey(Schema.Boolean),
  /** A prepared box exists to copy, so the first start is quick. Null when `lim-boat` could not ask Boat. */
  prepared: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});
export type BoatTemplate = typeof BoatTemplate.Type;

/** A machine without `lim-boat` has no Boat, so clients do not offer it there at all. */
export const BoatAvailability = Schema.Struct({ installed: Schema.Boolean });
export type BoatAvailability = typeof BoatAvailability.Type;

export const BoatProjectPreflight = Schema.Struct({
  /** Why a new thread of this project cannot run on Boat, or null when it can. */
  refused: Schema.NullOr(Schema.String),
  /** Empty when `lim-boat` has no templates for the repo or predates them. */
  templates: Schema.Array(BoatTemplate),
});
export type BoatProjectPreflight = typeof BoatProjectPreflight.Type;

/** `lim-boat`'s exit codes, then what T3 finds before or around a call. */
export const BoatErrorReason = Schema.Literals([
  "setup-failed",
  "template-refused",
  "not-allowed",
  "needs-merge",
  "no-box",
  "box-stopped",
  "sync-failed",
  "failed",
  "timed-out",
  "not-installed",
  "unreadable-output",
  "not-a-boat-thread",
  "no-worktree",
  "box-gone",
  "store",
]);
export type BoatErrorReason = typeof BoatErrorReason.Type;

export class BoatError extends Schema.TaggedError<BoatError>()("BoatError", {
  reason: BoatErrorReason,
  /** What `lim-boat` said, which names the way on. */
  message: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
}) {}

const REASON_BY_EXIT_CODE: Readonly<Record<number, BoatErrorReason>> = {
  117: "setup-failed",
  118: "template-refused",
  119: "not-allowed",
  120: "needs-merge",
  121: "no-box",
  122: "box-stopped",
  123: "sync-failed",
};

export const boatErrorReason = (exitCode: number): BoatErrorReason =>
  REASON_BY_EXIT_CODE[exitCode] ?? "failed";

export const BoatThreadView = Schema.Struct({
  /** Null for a thread that does not run on Boat. */
  binding: Schema.NullOr(BoatBinding),
  /** `lim-boat status` as of this read, or null when it could not be read. */
  status: Schema.NullOr(BoatStatus),
  /** Why `status` could not be read. */
  statusError: Schema.NullOr(Schema.String),
  /** T3 is starting the box now. */
  starting: Schema.Boolean,
  /** The box is another thread's, and this one works in the same worktree. */
  shared: Schema.Boolean,
  /** No other thread in the list works in this worktree, so without this one nobody sees the box. */
  lastInWorktree: Schema.Boolean,
});
export type BoatThreadView = typeof BoatThreadView.Type;

export const NOT_A_BOAT_THREAD: BoatThreadView = {
  binding: null,
  status: null,
  statusError: null,
  starting: false,
  shared: false,
  lastInWorktree: false,
};

/** Refuses a Boat thread's messages for as long as T3 knows of no box for it. */
export const BOAT_NEVER_STARTED =
  "This thread's Boat box never started, and its work will not run on this machine instead. Retry the start from the thread's details, then send your message again.";
/** How a launch that failed at its Boat step begins its error. */
export const BOAT_LAUNCH_FAILED = "Workspace preparation failed during start boat box:";

/**
 * Whether a thread's error only said that its box did not start, and the box has since. A launch
 * that failed in the setup keeps its box, so its error holds until the setup is done.
 */
export const boatSettlesError = (error: string, view: BoatThreadView): boolean => {
  if (error.includes(BOAT_NEVER_STARTED)) {
    return view.binding === null || view.binding.boxId !== undefined;
  }
  const phase = boatPhase(view);
  return (
    error.startsWith(BOAT_LAUNCH_FAILED) &&
    (phase === "usable" || phase === "stopping" || phase === "stopped")
  );
};

export const BoatActionResult = Schema.Struct({
  /** What `lim-boat` reported, such as the files `back` changed here. */
  output: Schema.String,
  view: BoatThreadView,
});
export type BoatActionResult = typeof BoatActionResult.Type;

const USABLE_STATES: ReadonlySet<string> = new Set(["ready", "idle", "running"]);
const STOPPED_STATES: ReadonlySet<string> = new Set(["stopped", "error"]);

export type BoatPhase =
  /** T3 is starting the box. */
  | "starting"
  /** `lim-boat status` failed, so a box may exist. */
  | "unknown"
  /** No box was ever created: the first start failed. */
  | "never-started"
  /** The box was deleted. Another start would create, and bill, a new one. */
  | "gone"
  | "setup-running"
  /** The box is there and its template's setup failed. */
  | "setup-failed"
  | "stopping"
  /** Stopped with its disk kept: a start wakes this same box. */
  | "stopped"
  | "usable"
  /** Boat reports a state in between, such as while it creates the box. */
  | "pending";

export const boatPhase = (view: BoatThreadView): BoatPhase => {
  if (view.starting) return view.status?.setup === "running" ? "setup-running" : "starting";
  if (view.binding === null || view.status === null) return "unknown";
  const { box, state, setup } = view.status;
  if (box === null) return view.binding.boxId === undefined ? "never-started" : "gone";
  if (state === "stopping") return "stopping";
  if (state !== null && STOPPED_STATES.has(state)) return "stopped";
  if (setup === "running") return "setup-running";
  if (setup === "failed") return "setup-failed";
  return state !== null && USABLE_STATES.has(state) ? "usable" : "pending";
};

/** When a box that is up stops by itself. A stopped box's old time says nothing. */
export const boatStopsAt = ({ status }: BoatThreadView): string | null =>
  status !== null && status.state !== null && USABLE_STATES.has(status.state)
    ? (status.stopsAt ?? null)
    : null;

/**
 * The thread has a box, running or stopped, or may have one: false only once `lim-boat` has said
 * there is none. Its worktree must stay as long as it does.
 */
export const boatHasBox = (view: BoatThreadView): boolean =>
  view.binding !== null && (view.starting || view.status === null || view.status.box !== null);

export const FORK_BOAT_WS_METHODS = {
  getAvailability: "forkBoat.getAvailability",
  preflightProject: "forkBoat.preflightProject",
  getThreadStatus: "forkBoat.getThreadStatus",
  startBox: "forkBoat.startBox",
  extendBox: "forkBoat.extendBox",
  bringBack: "forkBoat.bringBack",
  finishBox: "forkBoat.finishBox",
} as const;

export const FORK_BOAT_RPC_SCOPES = {
  [FORK_BOAT_WS_METHODS.getAvailability]: AuthOrchestrationReadScope,
  [FORK_BOAT_WS_METHODS.preflightProject]: AuthOrchestrationReadScope,
  [FORK_BOAT_WS_METHODS.getThreadStatus]: AuthOrchestrationReadScope,
  [FORK_BOAT_WS_METHODS.startBox]: AuthOrchestrationOperateScope,
  [FORK_BOAT_WS_METHODS.extendBox]: AuthOrchestrationOperateScope,
  [FORK_BOAT_WS_METHODS.bringBack]: AuthOrchestrationOperateScope,
  [FORK_BOAT_WS_METHODS.finishBox]: AuthOrchestrationOperateScope,
} as const;

const rpcError = Schema.Union([BoatError, EnvironmentAuthorizationError]);
const threadPayload = Schema.Struct({ threadId: ThreadId });

export const FORK_BOAT_RPCS = [
  Rpc.make(FORK_BOAT_WS_METHODS.getAvailability, {
    payload: Schema.Struct({}),
    success: BoatAvailability,
    error: rpcError,
  }),
  Rpc.make(FORK_BOAT_WS_METHODS.preflightProject, {
    payload: Schema.Struct({ projectId: ProjectId }),
    success: BoatProjectPreflight,
    error: rpcError,
  }),
  Rpc.make(FORK_BOAT_WS_METHODS.getThreadStatus, {
    payload: threadPayload,
    success: BoatThreadView,
    error: rpcError,
  }),
  Rpc.make(FORK_BOAT_WS_METHODS.startBox, {
    payload: threadPayload,
    success: BoatActionResult,
    error: rpcError,
  }),
  Rpc.make(FORK_BOAT_WS_METHODS.extendBox, {
    payload: Schema.Struct({
      threadId: ThreadId,
      hours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
    }),
    success: BoatActionResult,
    error: rpcError,
  }),
  Rpc.make(FORK_BOAT_WS_METHODS.bringBack, {
    payload: threadPayload,
    success: BoatActionResult,
    error: rpcError,
  }),
  Rpc.make(FORK_BOAT_WS_METHODS.finishBox, {
    payload: threadPayload,
    success: BoatActionResult,
    error: rpcError,
  }),
] as const;
