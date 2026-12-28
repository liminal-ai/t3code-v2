import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatError, FORK_BOAT_WS_METHODS, NOT_A_BOAT_THREAD } from "@t3tools/contracts/fork/boat";
import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { BoatService } from "./BoatService.ts";

const M = FORK_BOAT_WS_METHODS;

export const RPC_AGGREGATES = {
  [M.getAvailability]: "forkBoat",
  [M.preflightProject]: "forkBoat",
  [M.getThreadStatus]: "forkBoat",
  [M.startBox]: "forkBoat",
  [M.extendBox]: "forkBoat",
  [M.bringBack]: "forkBoat",
  [M.finishBox]: "forkBoat",
} as const;

interface ThreadInput {
  readonly threadId: ThreadId;
}

const handlersFor = (boat: BoatService["Service"]) =>
  ({
    [M.getAvailability]: () => boat.availability,
    [M.preflightProject]: (input: { readonly projectId: ProjectId }) =>
      boat.preflightProject(input.projectId),
    [M.getThreadStatus]: (input: ThreadInput) => boat.threadView(input.threadId),
    [M.startBox]: (input: ThreadInput) => boat.startBox(input.threadId),
    [M.extendBox]: (input: ThreadInput & { readonly hours: number }) =>
      boat.extendBox(input.threadId, input.hours),
    [M.bringBack]: (input: ThreadInput) => boat.bringBack(input.threadId),
    [M.finishBox]: (input: ThreadInput) => boat.finishBox(input.threadId),
  }) as const;

const unavailable = () =>
  Effect.fail(
    new BoatError({
      reason: "failed",
      message: "Boat is not available on this server.",
      exitCode: null,
    }),
  );

/** Every Boat RPC; harnesses built without the Boat layer answer with an error. */
export const wsHandlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(BoatService);
  if (Option.isSome(service)) return handlersFor(service.value);
  return {
    [M.getAvailability]: () => Effect.succeed({ installed: false }),
    [M.preflightProject]: unavailable,
    [M.getThreadStatus]: () => Effect.succeed(NOT_A_BOAT_THREAD),
    [M.startBox]: unavailable,
    [M.extendBox]: unavailable,
    [M.bringBack]: unavailable,
    [M.finishBox]: unavailable,
  } as const;
});

/** Fails a client's worktree removal while a Boat thread's box holds that worktree's work. */
export const worktreeRemovalCheck = Effect.gen(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(BoatService));
  return Effect.fn("BoatRpc.checkWorktreeRemoval")(function* (input: {
    readonly cwd: string;
    readonly path: string;
  }) {
    const hold = service === undefined ? null : yield* service.worktreeHold(input.path);
    if (hold === null) return;
    return yield* new GitCommandError({
      operation: "BoatService.worktreeHold",
      command: "git worktree remove",
      cwd: input.cwd,
      detail: hold,
    });
  });
});
