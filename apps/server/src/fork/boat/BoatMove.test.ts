import { assert, it } from "@effect/vitest";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  type BoatLaunchFixture,
  launch,
  projectId,
  send,
  storeProject,
  withBoat,
} from "../../../testkit/BoatLaunchHarness.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as BoatService from "./BoatService.ts";

/** A Boat thread with a box whose setup failed, so no work of its own holds the thread back. */
const idle = Effect.fnUntraced(function* ({ boat, repo }: BoatLaunchFixture) {
  yield* storeProject(repo);
  yield* boat.control({ fail: { start: { exit: 117, stderr: "setup failed", keepsBox: true } } });
  const { thread } = yield* launch("move", { enabled: true, templateId: "browser" });
  yield* boat.control({});
  return { threadId: thread.id, worktreePath: thread.worktreePath! };
});

const toProject = (threadId: ThreadId, worktreePath: string, attempt: number) => ({
  type: "thread.workspace.move" as const,
  commandId: CommandId.make(`command:move:${attempt}`),
  threadId,
  projectId,
  worktreePath: null,
  expectedProjectId: projectId,
  expectedWorktreePath: worktreePath,
});
const toCheckout = (threadId: ThreadId, _worktreePath: string, attempt: number) => ({
  type: "thread.metadata.update" as const,
  commandId: CommandId.make(`command:checkout:${attempt}`),
  threadId,
  branch: "main",
  worktreePath: null,
});

const messageOf = (error: { readonly cause?: unknown }) => String(error.cause);

it.live.each([
  ["a move to the project", toProject],
  ["a switch to the project's checkout", toCheckout],
] as const)("%s waits until the box is deleted, then ends the Boat thread", ([, leave]) =>
  withBoat((fixture) =>
    Effect.gen(function* () {
      const { boat } = fixture;
      const service = yield* BoatService.BoatService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId, worktreePath } = yield* idle(fixture);
      const boxId = (yield* boat.boxes)[worktreePath]!.box;
      const attempt = (count: number) => threads.dispatch(leave(threadId, worktreePath, count));
      const whereItIs = Effect.map(
        threads.getThreadProjection(threadId),
        ({ thread }) => thread.worktreePath,
      );

      const running = messageOf(yield* attempt(1).pipe(Effect.flip));
      assert.include(running, `Boat box ${boxId} belongs to its current worktree`);
      assert.include(running, "lim-boat finish --discard");
      yield* boat.changeBox(worktreePath, { state: "stopped" });
      assert.include(messageOf(yield* attempt(2).pipe(Effect.flip)), "`lim-boat start`");
      yield* boat.control({ fail: { status: { exit: 125, stderr: "Boat did not answer" } } });
      assert.include(messageOf(yield* attempt(3).pipe(Effect.flip)), "Boat did not answer");
      assert.equal(yield* whereItIs, worktreePath);
      assert.include(yield* service.turnGuidance(threadId), boxId);

      yield* boat.control({});
      yield* boat.changeBox(worktreePath, null);
      yield* attempt(4);
      assert.isNull(yield* whereItIs);
      assert.isUndefined(yield* service.turnGuidance(threadId));
      assert.isNull((yield* service.threadView(threadId)).binding);
      assert.equal((yield* send(threadId, "after-move")).storedEvents.length > 0, true);
    }),
  ),
);

it.live(
  "a thread that shares the box stays with it too, and an ordinary one asks no lim-boat",
  () =>
    withBoat((fixture) =>
      Effect.gen(function* () {
        const { boat } = fixture;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { worktreePath } = yield* idle(fixture);
        const neighbour = (yield* launch("neighbour", { worktreePath })).thread.id;
        const refused = yield* threads
          .dispatch(toProject(neighbour, worktreePath, 1))
          .pipe(Effect.flip);
        assert.include(messageOf(refused), "Once no thread needs the box");

        const ordinary = (yield* launch("ordinary")).thread;
        const calls = (yield* boat.calls).length;
        yield* threads.dispatch(toCheckout(ordinary.id, ordinary.worktreePath!, 2));
        assert.equal((yield* boat.calls).length, calls);
      }),
    ),
);

it.live(
  "without a box ever made, a move ends the Boat thread and a cancelled launch does not",
  () =>
    withBoat(({ boat, repo }) =>
      Effect.gen(function* () {
        const service = yield* BoatService.BoatService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* storeProject(repo);
        yield* boat.control({ fail: { start: { exit: 125, stderr: "the account is full" } } });
        const { thread } = yield* launch("unstarted", { enabled: true });
        yield* threads.dispatch(toProject(thread.id, thread.worktreePath!, 1));
        assert.isUndefined(yield* service.binding(thread.id));
        assert.equal((yield* send(thread.id, "after-move")).storedEvents.length > 0, true);

        // The rollback of a cancelled launch clears the worktree like this, and may be retried.
        const rolledBack = (yield* launch("rolled-back", { enabled: true })).thread;
        yield* threads.dispatch(toCheckout(rolledBack.id, rolledBack.worktreePath!, 2));
        const refused = yield* send(rolledBack.id, "after-rollback").pipe(Effect.flip);
        assert.include(messageOf(refused), "will not run on this machine instead");
      }),
    ),
);
