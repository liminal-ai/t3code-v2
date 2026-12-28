/** What a thread launch does for Boat, so the launch service only names the steps. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatError, type BoatLaunch } from "@t3tools/contracts/fork/boat";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { BoatService } from "./BoatService.ts";

/** One box serves one checkout, so a Boat launch fails rather than drop repositories or run here. */
export const requireOneRepository = (boat: BoatLaunch | undefined, isOneRepository: boolean) =>
  boat === undefined || isOneRepository
    ? Effect.void
    : Effect.fail(
        new TaskFolderError({
          operation: "create",
          detail:
            "Boat needs a project that is a single Git repository. Choose New worktree for this project instead.",
        }),
      );

export const make = Effect.gen(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(BoatService));
  return {
    /** Recorded before anything is made, so no later step can take the thread for a local one. */
    bind: Effect.fn("BoatLaunches.bind")(function* (
      threadId: ThreadId,
      boat: BoatLaunch | undefined,
    ) {
      if (boat === undefined) return;
      if (service === undefined) {
        return yield* new BoatError({
          reason: "failed",
          message: "Boat is not available on this server.",
          exitCode: null,
        });
      }
      yield* service.bind(threadId, { templateId: boat.templateId });
    }),
    /** Starts a Boat thread's box and says which one it got, or null for any other thread. */
    startBox: Effect.fn("BoatLaunches.startBox")(function* (input: {
      readonly threadId: ThreadId;
      readonly worktreePath: string;
      readonly onStart: (detail: string) => Effect.Effect<void>;
      readonly onNote: (line: string) => Effect.Effect<void>;
    }) {
      if (service === undefined || (yield* service.binding(input.threadId)) === undefined) {
        return null;
      }
      yield* input.onStart("Starting the Boat box");
      const status = yield* service.start(input);
      return `Boat box ${status.box ?? ""}${status.template == null ? "" : ` (${status.template})`}`;
    }),
    holdsWorktree: (worktreePath: string) =>
      service === undefined
        ? Effect.succeed(false)
        : service.worktreeHold(worktreePath).pipe(Effect.map((hold) => hold !== null)),
  };
});
