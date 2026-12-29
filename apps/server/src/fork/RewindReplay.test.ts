import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  drain,
  effectOf,
  layerRewind,
  makeRewindWorld,
  notes,
  projection,
  requestRewind,
  restartBeforeSettled,
  type RewindWorld,
  seedRewindThread,
  writeNotes,
} from "../../testkit/RewindFixture.ts";

const first = CommandId.make("rewind:first");
const second = CommandId.make("rewind:second");

const withRewound = <A, E, R>(test: (world: RewindWorld) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const world = yield* makeRewindWorld;
    return yield* Effect.gen(function* () {
      yield* seedRewindThread(world);
      yield* requestRewind(first);
      yield* drain;
      assert.equal(yield* notes(world), "after run 1\n");
      return yield* test(world);
    }).pipe(Effect.provide(layerRewind(world)));
  }).pipe(Effect.scoped);

it.effect("a rewind that runs again after a restart keeps files written since it committed", () =>
  withRewound((world) =>
    Effect.gen(function* () {
      const before = yield* projection;
      yield* writeNotes(world, "written after the rewind\n");
      yield* restartBeforeSettled(first);
      assert.equal((yield* effectOf(first)).status, "pending");

      yield* drain;

      const effect = yield* effectOf(first);
      assert.deepEqual([effect.status, effect.attemptCount], ["succeeded", 2]);
      assert.equal(yield* notes(world), "written after the rewind\n");
      assert.deepEqual(world.effects, ["session", "conversation"]);
      const after = yield* projection;
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerThreads, before.providerThreads);
    }),
  ),
);

it.effect("a new rewind to the same place restores the files again", () =>
  withRewound((world) =>
    Effect.gen(function* () {
      yield* writeNotes(world, "written after the rewind\n");

      yield* requestRewind(second);
      yield* drain;

      assert.equal((yield* effectOf(second)).status, "succeeded");
      assert.equal(yield* notes(world), "after run 1\n");
    }),
  ),
);

it.effect("a rewind that failed before it committed restores the files when it runs again", () =>
  Effect.gen(function* () {
    const world = yield* makeRewindWorld;
    world.before = (effect) =>
      effect === "conversation" && world.effects.length === 2
        ? Effect.die(new Error("the provider was not ready"))
        : Effect.void;
    yield* Effect.gen(function* () {
      yield* seedRewindThread(world);
      yield* requestRewind(first);
      yield* drain;
      assert.equal((yield* effectOf(first)).status, "pending");
      assert.equal(yield* notes(world), "after run 2\n");

      yield* drain;

      assert.equal((yield* effectOf(first)).status, "succeeded");
      assert.equal(yield* notes(world), "after run 1\n");
    }).pipe(Effect.provide(layerRewind(world)));
  }).pipe(Effect.scoped),
);
