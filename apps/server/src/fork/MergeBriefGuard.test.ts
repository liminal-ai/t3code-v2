import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as MergeBriefGuard from "./MergeBriefGuard.ts";
import { makeFakeGh } from "./MergeBriefGuard.testkit.ts";

const layerTest = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const input = { host: "github.com", repository: "acme/app", baseBranch: "feat/lower" };

const governanceOf = (command: string) =>
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    return yield* MergeBriefGuard.readGovernance(runner, input).pipe(
      Effect.provideService(MergeBriefGuard.GhCommand, command),
    );
  });

it.layer(layerTest)("MergeBriefGuard", (it) => {
  it.effect("asks the host for the brief on the default branch and the base branch", () =>
    Effect.gen(function* () {
      const gh = yield* makeFakeGh;
      yield* gh.briefs(false, false);
      assert.deepEqual(yield* governanceOf(gh.command), { _tag: "Ungoverned" });
      const args = (yield* gh.args) ?? [];
      assert.deepEqual(args.slice(0, 4), ["api", "graphql", "--hostname", "github.com"]);
      assert.include(args, "owner=acme");
      assert.include(args, "name=app");
      assert.include(args, "base=refs/heads/feat/lower:.agents/merge-brief.md");
      assert.isTrue(args.some((arg) => arg.includes('"HEAD:.agents/merge-brief.md"')));
    }).pipe(Effect.scoped),
  );

  it.effect("is governed when either branch carries the brief", () =>
    Effect.gen(function* () {
      const gh = yield* makeFakeGh;
      yield* gh.briefs(true, false);
      assert.deepEqual(yield* governanceOf(gh.command), {
        _tag: "Governed",
        on: ["its default branch"],
      });
      yield* gh.briefs(false, true);
      assert.deepEqual(yield* governanceOf(gh.command), {
        _tag: "Governed",
        on: ["the PR's base branch feat/lower"],
      });
      yield* gh.briefs(true, true);
      assert.deepEqual(yield* governanceOf(gh.command), {
        _tag: "Governed",
        on: ["its default branch", "the PR's base branch feat/lower"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("cannot confirm a repository the host does not show", () =>
    Effect.gen(function* () {
      const gh = yield* makeFakeGh;
      yield* gh.answer({
        response: JSON.stringify({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }),
        stderr: "gh: Could not resolve to a Repository with the name 'acme/app'.\n",
        exit: 1,
      });
      assert.deepEqual(yield* governanceOf(gh.command), {
        _tag: "Unknown",
        reason: "gh: Could not resolve to a Repository with the name 'acme/app'.",
      });
      yield* gh.answer({ response: JSON.stringify({ data: { repository: null } }) });
      assert.deepEqual(yield* governanceOf(gh.command), {
        _tag: "Unknown",
        reason: "gh exited 0.",
      });
      yield* gh.answer({
        response: JSON.stringify({
          data: { repository: { onDefault: null, onBase: null } },
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
        }),
      });
      assert.deepEqual(yield* governanceOf(gh.command), {
        _tag: "Unknown",
        reason: "API rate limit exceeded",
      });
      yield* gh.answer({ response: "not json" });
      assert.equal((yield* governanceOf(gh.command))._tag, "Unknown");
    }).pipe(Effect.scoped),
  );

  it.effect("cannot confirm a repository that is not owner/name", () =>
    Effect.gen(function* () {
      const gh = yield* makeFakeGh;
      yield* gh.briefs(false, false);
      const runner = yield* ProcessRunner.ProcessRunner;
      for (const repository of ["acme", "acme/", "/app", "acme/app/extra"]) {
        const governance = yield* MergeBriefGuard.readGovernance(runner, {
          ...input,
          repository,
        }).pipe(Effect.provideService(MergeBriefGuard.GhCommand, gh.command));
        assert.equal(governance._tag, "Unknown", repository);
      }
      assert.isNull(yield* gh.args);
    }).pipe(Effect.scoped),
  );

  it.effect("cannot confirm when gh does not run", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const governance = yield* governanceOf(path.join("/nonexistent", "gh"));
      assert.equal(governance._tag, "Unknown");
    }),
  );

  it.effect("sends the agent to the merge gate and its operator waiver", () =>
    Effect.sync(() => {
      const target = { repository: "acme/app", number: 42 };
      const governed = MergeBriefGuard.refusal(target, {
        _tag: "Governed",
        on: ["its default branch"],
      }).message;
      assert.include(
        governed,
        "pull_request_merge is blocked on repositories governed by .agents/merge-brief.md",
      );
      assert.include(
        governed,
        "acme/app is governed by .agents/merge-brief.md on its default branch",
      );
      assert.include(
        governed,
        "~/.agents/skills/poteto-mode/scripts/merge-gate/merge-gate --repo acme/app --pr 42",
      );
      assert.include(governed, "--operator-waiver");
      const unknown = MergeBriefGuard.refusal(target, {
        _tag: "Unknown",
        reason: "gh: offline",
      }).message;
      assert.include(
        unknown,
        "could not confirm that acme/app has no .agents/merge-brief.md (gh: offline)",
      );
      assert.include(unknown, "merge-gate --repo acme/app --pr 42");
    }),
  );
});
