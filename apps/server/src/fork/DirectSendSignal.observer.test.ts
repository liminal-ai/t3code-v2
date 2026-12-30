import { assert, it } from "@effect/vitest";
import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import type * as DirectSendSignal from "./DirectSendSignal.ts";
import {
  limbase,
  makeObserverLayer,
  modelSelection,
  observer,
  recipient,
  source,
  start,
  until,
  untilEffect,
} from "./DirectSendSignal.testkit.ts";

const flagged = `The upload is still missing. ${"I have asked for it before. ".repeat(60)}Please.`;

/** The source works, two messages wait behind it, and the second is flagged. Then a steer lands. */
const busySource = Effect.fn(function* () {
  let wake: DirectSendSignal.Wake | undefined;
  const { signal, read, web } = yield* start(
    limbase((send) => {
      if (send.messageId === "second") {
        const { sourceThreadId, messageId, sentAt } = send;
        wake = { episodeId: "a".repeat(32), sourceThreadId, messageId, sentAt };
      }
      return Effect.succeed({ wake: wake ?? null });
    }),
  );
  yield* web.send("work", "Build the preview.");
  yield* untilEffect(
    Effect.map(read(source), ({ providerTurns }) => providerTurns[0]?.status === "running"),
  );
  yield* web.send("first", "Which option is next?", { dispatchMode: "queue" });
  yield* web.send("second", flagged, { dispatchMode: "queue" });
  yield* until(() => signal.counts["wake-accepted"] === 1);
  yield* web.send("steer", "Thanks.", { dispatchMode: "steer" });
  yield* until(() => signal.counts["wake-repeated"] === 1);
  // The notice's own turn runs, as it would for an agent that reads it.
  yield* untilEffect(Effect.map(read(recipient), ({ runs }) => runs[0]?.status === "running"));
  // An edit in the same millisecond would look like none.
  yield* TestClock.adjust("1 minute");
  return { read, web, wake: wake! };
});

const run = <A, E, R>(test: (finishWork: Effect.Effect<unknown>) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const done = yield* Deferred.make<void>();
    const adapter = makeCapturingCodexAdapter(turns, {
      response: "Done.",
      modelSelection,
      holdTurn: Deferred.await(done),
    });
    return yield* test(Deferred.succeed(done, undefined)).pipe(
      Effect.provide(makeObserverLayer(adapter)),
    );
  });

/** What both tools show for the flagged message, by its id alone. */
const look = Effect.fn(function* (wake: DirectSendSignal.Wake) {
  const same = ({ messageId }: { readonly messageId: string | null }) =>
    messageId === wake.messageId;
  const history = (yield* observer.history()).filter(same);
  const queued = (yield* observer.queue()).filter(same);
  return { history, queued };
});
const finished = (read: Effect.Success<ReturnType<typeof busySource>>["read"]) =>
  untilEffect(
    Effect.map(read(source), ({ runs }) =>
      runs.every(({ status }) => status === "completed" || status === "cancelled"),
    ),
  );
const isLater = (time: string, sentAt: string) => Date.parse(time) > Date.parse(sentAt);

it.effect("unchanged: the queue has the whole message by its id, then the history does", () =>
  run((finishWork) =>
    Effect.gen(function* () {
      const { read, wake } = yield* busySource();
      const ids = (yield* observer.history()).map(({ messageId }) => messageId);
      assert.includeMembers(ids, ["work", "steer"]);
      assert.deepEqual(
        (yield* observer.queue()).map(({ messageId }) => messageId),
        ["first", "second"],
      );
      const waiting = yield* look(wake);
      assert.isEmpty(waiting.history);
      assert.lengthOf(waiting.queued, 1);
      assert.isTrue(waiting.queued[0]!.truncated);
      assert.deepInclude(yield* observer.readQueued(waiting.queued[0]!.queuedRunId), {
        messageId: "second",
        sentAt: wake.sentAt,
        updatedAt: wake.sentAt,
        text: flagged,
        truncated: false,
      });

      yield* finishWork;
      yield* finished(read);
      const started = yield* look(wake);
      assert.isEmpty(started.queued);
      assert.lengthOf(started.history, 1);
      assert.isTrue(started.history[0]!.textTruncated);
      assert.equal(yield* observer.wholeText(started.history[0]!.itemId), flagged);
      // Nobody edited it, and its one time still moved, so that time cannot stand for an edit.
      assert.isTrue(isLater(started.history[0]!.updatedAt, wake.sentAt));
    }),
  ),
);

it.effect("never queued: its time stays the moment it was sent, so it is known unchanged", () =>
  run((finishWork) =>
    Effect.gen(function* () {
      const { read } = yield* busySource();
      const sent = new Map(
        (yield* read(source)).messages.map(({ id, createdAt }) => [
          String(id),
          DateTime.formatIso(createdAt),
        ]),
      );
      const times = Effect.map(observer.history(), (items) =>
        items.flatMap(({ messageId, updatedAt }) =>
          messageId === "work" || messageId === "steer" ? [[messageId, updatedAt]] : [],
        ),
      );
      const unchanged = [
        ["work", sent.get("work")],
        ["steer", sent.get("steer")],
      ];
      assert.sameDeepMembers(yield* times, unchanged);
      yield* finishWork;
      yield* finished(read);
      assert.sameDeepMembers(yield* times, unchanged);
    }),
  ),
);

it.effect("edited while it waits: the queue shows it, and the history afterwards cannot", () =>
  run((finishWork) =>
    Effect.gen(function* () {
      const { read, web, wake } = yield* busySource();
      yield* web.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit"),
        threadId: source,
        runId: RunId.make((yield* look(wake)).queued[0]!.queuedRunId),
        text: "Never mind.",
      });
      const waiting = yield* look(wake);
      assert.isEmpty(waiting.history);
      assert.deepInclude(waiting.queued[0], { sentAt: wake.sentAt, text: "Never mind." });
      assert.isTrue(isLater(waiting.queued[0]!.updatedAt, wake.sentAt));

      yield* finishWork;
      yield* finished(read);
      const started = yield* look(wake);
      assert.isEmpty(started.queued);
      // The new text under the same id, with nothing that says it is new.
      assert.equal(started.history[0]!.text, "Never mind.");
      assert.isTrue(isLater(started.history[0]!.updatedAt, wake.sentAt));
    }),
  ),
);

it.effect("withdrawn: neither tool has it, then or later", () =>
  run((finishWork) =>
    Effect.gen(function* () {
      const { read, web, wake } = yield* busySource();
      yield* web.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:cancel"),
        threadId: source,
        runId: RunId.make((yield* look(wake)).queued[0]!.queuedRunId),
      });
      assert.deepEqual(yield* look(wake), { history: [], queued: [] });
      yield* finishWork;
      yield* finished(read);
      assert.deepEqual(yield* look(wake), { history: [], queued: [] });
    }),
  ),
);
