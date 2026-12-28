import { assert, it } from "@effect/vitest";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { boatHasBox, boatPhase } from "@t3tools/contracts/fork/boat";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  commandsOf,
  launch,
  send,
  settled,
  startLaunch,
  startsOf,
  withBoat,
} from "../../../testkit/BoatLaunchHarness.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as BoatRpc from "./BoatRpc.ts";
import * as BoatService from "./BoatService.ts";

/** A Boat thread with a running box. */
const launched = Effect.gen(function* () {
  const { thread } = yield* launch("box", { enabled: true, templateId: "browser" });
  const service = yield* BoatService.BoatService;
  const { boxId } = (yield* service.binding(thread.id))!;
  return { service, threadId: thread.id, worktreePath: thread.worktreePath!, boxId: boxId! };
});
const phaseOf = (service: BoatService.BoatService["Service"], threadId: ThreadId) =>
  Effect.map(service.threadView(threadId), boatPhase);

it.live("after a restart, a stopped box wakes with its own template and the same guidance", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      const guidance = yield* service.turnGuidance(threadId);
      yield* boat.changeBox(worktreePath, { state: "stopped" });

      const restarted = Layer.fresh(boat.layer).pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient)),
        Layer.provide(ServerSettings.layerTest()),
      );
      yield* Effect.gen(function* () {
        const later = yield* BoatService.BoatService;
        const stopped = yield* later.threadView(threadId);
        assert.equal(boatPhase(stopped), "stopped");
        assert.equal(stopped.status?.box, boxId);

        const { view } = yield* later.startBox(threadId);
        assert.equal(boatPhase(view), "usable");
        assert.equal(view.status?.box, boxId);
        assert.equal(view.status?.template, "browser");
        assert.equal(yield* later.turnGuidance(threadId), guidance);
      }).pipe(Effect.provide(restarted));
      assert.deepEqual(startsOf(yield* boat.calls), ["start --template browser", "start"]);
      assert.equal(Object.keys(yield* boat.boxes).length, 1);
    }),
  ),
);

it.live("Finish & stop keeps the box, which wakes as it was and still holds the worktree", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      assert.include(yield* service.worktreeHold(worktreePath), "is running for this worktree");
      const guidance = yield* service.turnGuidance(threadId);

      const { output, view } = yield* service.finishBox(threadId);
      assert.include(output, "with its disk kept");
      assert.equal(boatPhase(view), "stopping");
      assert.equal(view.status?.box, boxId);
      assert.equal(yield* phaseOf(service, threadId), "stopped");
      assert.isTrue(boatHasBox(view));
      const hold = yield* service.worktreeHold(worktreePath);
      assert.include(hold, "may still hold results");
      assert.include(hold, "lim-boat finish --discard");

      const { view: woken } = yield* service.startBox(threadId);
      assert.equal(boatPhase(woken), "usable");
      assert.equal(woken.status?.box, boxId);
      assert.equal(woken.status?.template, "browser");
      assert.deepEqual(startsOf(yield* boat.calls), ["start --template browser", "start"]);
      assert.equal(yield* service.turnGuidance(threadId), guidance);
    }),
  ),
);

it.live("a client cannot remove the worktree until its box is deleted", () =>
  withBoat(({ boat, repo }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      const check = (yield* BoatRpc.worktreeRemovalCheck)({ cwd: repo, path: worktreePath });
      const running = yield* check.pipe(Effect.flip);
      assert.equal(running._tag, "GitCommandError");
      assert.include(running.detail, boxId);
      yield* service.finishBox(threadId);
      assert.include((yield* check.pipe(Effect.flip)).detail, "may still hold results");
      yield* boat.changeBox(worktreePath, null);
      yield* check;
    }),
  ),
);

it.live("a deleted box is never replaced by a start, and its worktree may go", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath } = yield* launched;
      yield* boat.changeBox(worktreePath, null);
      const view = yield* service.threadView(threadId);
      assert.equal(boatPhase(view), "gone");
      assert.isFalse(boatHasBox(view));
      assert.isNull(yield* service.worktreeHold(worktreePath));

      const refused = yield* service.startBox(threadId).pipe(Effect.flip);
      assert.equal(refused.reason, "box-gone");
      assert.equal(startsOf(yield* boat.calls).length, 1);
      assert.include(yield* service.turnGuidance(threadId), "ask the user first");
      assert.equal((yield* send(threadId, "after-discard")).storedEvents.length > 0, true);
    }),
  ),
);

it.live.each([
  [120, "no file was written here", "changed on both sides: src/a.ts.\nNext: git show the box's"],
  // It writes the box's files here before it looks for commands that still run.
  [
    125,
    "files the box changed:\n  M src/a.ts",
    "bx_1 still runs what may write more files. Next, then finish again:\n  lim-boat kill 4242",
  ],
] as const)(
  "a finish refused with exit %i keeps the box and shows all lim-boat said",
  ([exit, notes, stderr]) =>
    withBoat(({ boat }) =>
      Effect.gen(function* () {
        const { service, threadId, worktreePath, boxId } = yield* launched;
        yield* boat.control({ fail: { finish: { exit, stderr, notes } } });
        const refused = yield* service.finishBox(threadId).pipe(Effect.flip);
        assert.equal(refused.exitCode, exit);
        assert.equal(refused.message, `${notes}\nlim-boat: ${stderr}\n(exit ${exit})`);
        assert.equal((yield* boat.boxes)[worktreePath]?.box, boxId);
        assert.isNotNull(yield* service.worktreeHold(worktreePath));
        assert.deepEqual(
          commandsOf(yield* boat.calls).filter((command) => command.startsWith("finish")),
          ["finish"],
        );
      }),
    ),
);

it.live("a start names the file it will not send, even though status refuses nothing", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { service, threadId, worktreePath } = yield* launched;
      yield* boat.changeBox(worktreePath, { state: "stopped" });
      yield* fileSystem.writeFileString(`${worktreePath}/.env`, "KEY=1\n");
      const refused = yield* service.startBox(threadId).pipe(Effect.flip);
      assert.equal(refused.exitCode, 119);
      assert.include(refused.message, ".env");
      const { status } = yield* service.threadView(threadId);
      assert.isNull(status?.refused);
    }),
  ),
);

it.live("a box that cannot be checked, or whose thread is deleted, still holds its worktree", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete"),
        threadId,
      });
      assert.include(yield* service.worktreeHold(worktreePath), boxId);
      yield* boat.control({ fail: { status: { exit: 125, stderr: "Boat did not answer" } } });
      assert.include(yield* service.worktreeHold(worktreePath), "Boat did not answer");
      const view = yield* service.threadView(threadId);
      assert.equal(view.statusError, "lim-boat: Boat did not answer (exit 125)");
      assert.isTrue(boatHasBox(view));
    }),
  ),
);

it.live("another thread in the worktree runs its commands on the same box", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      const neighbour = (yield* launch("neighbour", { worktreePath })).thread.id;
      assert.equal(yield* service.turnGuidance(neighbour), yield* service.turnGuidance(threadId));
      const view = yield* service.threadView(neighbour);
      assert.isTrue(view.shared);
      assert.equal(view.status?.box, boxId);
      yield* service.extendBox(neighbour, 1);
      assert.equal((yield* boat.calls).at(-1)?.owner, threadId);

      const elsewhere = (yield* launch("elsewhere")).thread.id;
      assert.isUndefined(yield* service.turnGuidance(elsewhere));
    }),
  ),
);

it.live("the last listed thread in the worktree is the one to ask about its box", () =>
  withBoat(() =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const isLast = (id: ThreadId) =>
        Effect.map(service.threadView(id), (view) => view.lastInWorktree);
      assert.isTrue(yield* isLast(threadId));

      const neighbour = (yield* launch("neighbour", { worktreePath })).thread.id;
      assert.isFalse(yield* isLast(threadId));
      assert.isFalse(yield* isLast(neighbour));

      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-owner"),
        threadId,
      });
      const left = yield* service.threadView(neighbour);
      assert.isTrue(left.lastInWorktree);
      assert.isTrue(left.shared);
      assert.equal(left.status?.box, boxId);
      assert.equal(boatPhase((yield* service.finishBox(neighbour)).view), "stopping");

      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive-neighbour"),
        threadId: neighbour,
      });
      assert.isFalse(yield* isLast(neighbour));
      assert.include(yield* service.worktreeHold(worktreePath), boxId);
    }),
  ),
);

it.live("follows a box the agent replaces from its own shell", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath } = yield* launched;
      yield* boat.changeBox(worktreePath, { box: "bx_agent" });
      assert.equal((yield* service.threadView(threadId)).binding?.boxId, "bx_agent");
      assert.include(yield* service.turnGuidance(threadId), "bx_agent");
    }),
  ),
);

it.live("a failed setup shows as such until another start repairs it", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const service = yield* BoatService.BoatService;
      yield* boat.control({
        fail: { start: { exit: 117, stderr: "setup failed", keepsBox: true } },
      });
      const { thread } = yield* launch("setup", { enabled: true });
      assert.equal(yield* phaseOf(service, thread.id), "setup-failed");
      yield* boat.control({});
      assert.equal(boatPhase((yield* service.startBox(thread.id)).view), "usable");
    }),
  ),
);

it.live("a setup that was cut off is settled by another start of the same box", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId, worktreePath, boxId } = yield* launched;
      yield* boat.changeBox(worktreePath, { setup: "running" });
      assert.equal(yield* phaseOf(service, threadId), "setup-running");
      const { view } = yield* service.startBox(threadId);
      assert.equal(boatPhase(view), "usable");
      assert.equal(view.status?.box, boxId);
      assert.deepEqual(startsOf(yield* boat.calls), ["start --template browser", "start"]);
    }),
  ),
);

it.live("a first start that never made a box can be started again, with the chosen template", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const service = yield* BoatService.BoatService;
      yield* boat.control({ fail: { start: { exit: 125, stderr: "the account is full" } } });
      const { thread } = yield* launch("full", { enabled: true, templateId: "browser" });
      assert.equal(yield* phaseOf(service, thread.id), "never-started");
      assert.isNull(yield* service.worktreeHold(thread.worktreePath!));
      yield* boat.control({});
      const { view } = yield* service.startBox(thread.id);
      assert.equal(view.status?.template, "browser");
      assert.equal((yield* send(thread.id, "after-start")).storedEvents.length > 0, true);
    }),
  ),
);

it.live("extends a running box", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      const { service, threadId } = yield* launched;
      yield* service.extendBox(threadId, 2);
      assert.include(commandsOf(yield* boat.calls), "extend --hours 2");
    }),
  ),
);

it.live("cancelling a launch keeps the worktree of a box that is already up", () =>
  withBoat(({ boat, git, repo }) =>
    Effect.gen(function* () {
      const service = yield* BoatService.BoatService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      yield* boat.control({ delayMs: 60_000 });
      const threadId = yield* startLaunch("cancelled", { enabled: true });
      yield* tracker.stream({ threadId }).pipe(
        Stream.filter(
          (setup) =>
            setup?.stages.some((stage) => stage.tail.some((line) => line.includes("a new box"))) ===
            true,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      assert.equal(yield* phaseOf(service, threadId), "setup-running");
      assert.isTrue(yield* tracker.cancel(threadId));
      yield* settled(threadId);
      const [worktreePath] = Object.keys(yield* boat.boxes);
      const { stdout } = yield* git.execute({
        operation: "boat-box-test",
        cwd: repo,
        args: ["worktree", "list", "--porcelain"],
      });
      assert.include(stdout, worktreePath!);
      assert.isNotNull(yield* service.worktreeHold(worktreePath!));
    }).pipe(Effect.provide(WorktreeSetupTracker.layer)),
  ),
);
