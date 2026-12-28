import { assert, it } from "@effect/vitest";
import { CommandId, EventId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  commandsOf,
  failureText,
  launch,
  projectId,
  send,
  settled,
  startsOf,
  withBoat,
} from "../../../testkit/BoatLaunchHarness.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as BoatService from "./BoatService.ts";

it.live(
  "picks a template from the project's own checkout, then starts the box in the new worktree",
  () =>
    withBoat(({ boat, repo, git, localSetups }) =>
      Effect.gen(function* () {
        const service = yield* BoatService.BoatService;
        const projects = yield* ProjectStore.ProjectStoreV2;
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("event:boat:project"),
          type: "project.created",
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-12-28T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Project",
            workspaceRoot: repo,
            defaultModelSelection: null,
            scripts: [],
            trackedFolders: [],
            createdAt: "2026-12-28T00:00:00.000Z",
            updatedAt: "2026-12-28T00:00:00.000Z",
          },
        });
        const worktrees = git.execute({
          operation: "boat-launch-test",
          cwd: repo,
          args: ["worktree", "list", "--porcelain"],
        });
        const worktreesBefore = (yield* worktrees).stdout;

        const preflight = yield* service.preflightProject(projectId);
        assert.isNull(preflight.refused);
        assert.deepEqual(
          preflight.templates.map((template) => [template.id, template.default]),
          [
            ["node", true],
            ["browser", false],
          ],
        );
        assert.deepEqual(yield* boat.boxes, {});
        assert.equal((yield* worktrees).stdout, worktreesBefore);
        assert.deepEqual(
          (yield* boat.calls).map((call) => [call.command, call.cwd]),
          [["templates", repo]],
        );

        const thread = yield* launch("template", { enabled: true, templateId: "browser" });
        const worktreePath = thread.thread.worktreePath!;
        assert.equal(thread.runs[0]?.status, "starting");
        assert.notEqual(worktreePath, repo);
        assert.deepEqual(localSetups, []);
        const start = (yield* boat.calls).find((call) => call.command === "start");
        assert.deepEqual(start, {
          command: "start",
          args: ["--template", "browser"],
          cwd: worktreePath,
          owner: thread.thread.id,
          threadId: thread.thread.id,
        });

        const box = (yield* boat.boxes)[worktreePath]!;
        assert.equal(box.template, "browser");
        assert.deepEqual(yield* service.binding(thread.thread.id), {
          enabled: true,
          templateId: "browser",
          boxId: box.box,
        });
        const guidance = yield* service.turnGuidance(thread.thread.id);
        assert.include(guidance, box.box);
        assert.include(guidance, "browser");
      }),
    ),
);

it.live("shows the start's progress on the setup step and holds the agent until it ends", () =>
  withBoat(({ boat }) =>
    Effect.gen(function* () {
      yield* boat.control({ delayMs: 300 });
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const thread = yield* launch("progress", { enabled: true });
      const setup = (yield* tracker.get(thread.thread.id))?.stages.find(
        (stage) => stage.id === "setup-script",
      );
      assert.equal(setup?.status, "done");
      assert.match(setup?.detail ?? "", /^Boat box bx_\w+ \(node\)$/);
      assert.include(setup?.tail.join("\n"), "running the node setup");
      const calls = commandsOf(yield* boat.calls);
      assert.include(calls, "start", "no template was chosen, so lim-boat takes the default");
    }).pipe(Effect.provide(WorktreeSetupTracker.layer)),
  ),
);

it.live.each([
  [117, "the node setup failed: pnpm install exited 1; lim-boat start tries it again"],
  [118, "no template node for this repo"],
  [119, "this repo is not approved to go to Boat"],
  [125, "the account runs its limit of boxes"],
] as const)(
  "an exit %i from the first start fails the launch without a local run",
  ([exit, stderr]) =>
    withBoat(({ boat, localSetups }) =>
      Effect.gen(function* () {
        yield* boat.control({ fail: { start: { exit, stderr, keepsBox: exit === 117 } } });
        const thread = yield* launch("refused", { enabled: true, templateId: "node" });
        const threadId = thread.thread.id;
        assert.equal(thread.runs[0]?.status, "failed");
        assert.isNull(thread.runs[0]?.startedAt);
        assert.include(failureText(thread), stderr);
        assert.deepEqual(localSetups, []);
        assert.deepEqual(startsOf(yield* boat.calls), ["start --template node"]);

        const next = yield* send(threadId, "after-refusal").pipe(Effect.result);
        if (exit === 117) {
          // The box is there, so the agent can work on it and try its setup again.
          assert.equal(next._tag, "Success");
          assert.isDefined((yield* (yield* BoatService.BoatService).binding(threadId))?.boxId);
        } else {
          assert.equal(next._tag, "Failure");
          assert.include(JSON.stringify(next), "will not run on this machine instead");
        }
      }),
    ),
);

it.live("a retried launch keeps the first template, and a kept box keeps its own", () =>
  withBoat(({ boat, localSetups }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* boat.control({ fail: { start: { exit: 125, stderr: "the account is full" } } });
      const failed = yield* launch("retry", { enabled: true, templateId: "browser" });
      const threadId = failed.thread.id;
      const runId = RunId.make(failed.runs[0]!.id);

      yield* boat.control({
        fail: { start: { exit: 117, stderr: "setup failed", keepsBox: true } },
      });
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:retry:1"),
        threadId,
        runId,
      });
      yield* settled(threadId);
      yield* boat.control({});
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:retry:2"),
        threadId,
        runId,
      });
      const started = yield* settled(threadId);
      assert.equal(started.runs[0]?.status, "starting");
      assert.deepEqual(startsOf(yield* boat.calls), [
        "start --template browser",
        "start --template browser",
        "start",
      ]);
      assert.equal((yield* boat.boxes)[started.thread.worktreePath!]?.template, "browser");
      assert.deepEqual(localSetups, []);
    }),
  ),
);

it.live("an ordinary worktree thread runs its local setup and never calls lim-boat", () =>
  withBoat(({ boat, localSetups }) =>
    Effect.gen(function* () {
      const service = yield* BoatService.BoatService;
      const thread = yield* launch("ordinary");
      assert.equal(thread.runs[0]?.status, "starting");
      assert.deepEqual(localSetups, [thread.thread.worktreePath]);
      assert.isUndefined(yield* service.turnGuidance(thread.thread.id));
      assert.isNull((yield* service.threadView(thread.thread.id)).binding);
      assert.isNull(yield* service.worktreeHold(thread.thread.worktreePath!));
      assert.deepEqual(yield* boat.calls, []);
    }),
  ),
);

it.live("a project of several repositories refuses Boat instead of dropping it", () =>
  withBoat(
    ({ boat, localSetups }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const refused = yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: "main", boat: { enabled: true } },
          })
          .pipe(Effect.flip);
        assert.include(refused.message, "single Git repository");
        const thread = yield* launch("several", { enabled: true });
        assert.equal(thread.runs[0]?.status, "failed");
        assert.include(failureText(thread), "single Git repository");
        assert.deepEqual(localSetups, []);
        assert.deepEqual(yield* boat.calls, []);
      }),
    { trackedFolder: true },
  ),
);
