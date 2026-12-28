import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";

const story = (name: string, limbaseThreadId?: string) =>
  Story.make({
    name,
    providers: {
      claude: {
        driver: "claudeAgent",
        ...(limbaseThreadId === undefined ? {} : { nativeMetadata: { limbaseThreadId } }),
      },
    },
  });

/** A `/compact` that reports no usage, as the Claude adapter leaves one on Limbase. */
const unmeasuredCompact = (threadId: ThreadId) => [
  Story.when(Thread.send(threadId, "/compact")),
  Story.call(Provider.compactThread, { threadId, text: "/compact" }),
  Story.succeed(Provider.compactThread),
  Story.emit(Provider.turnRunning(threadId)),
  Story.emit(Provider.turnCompleted(threadId)),
];

/** Starts a turn that has measured nothing yet, and checks the context size it took over. */
const startsFrom = (threadId: ThreadId, text: string, usedTokens: number | undefined) => [
  // The stub stamps a turn's usage with the turn's start, and the newest usage wins.
  Story.advance("1 minute"),
  Story.when(Thread.send(threadId, text)),
  // A handoff of dropped prompts can come before the text.
  ...Story.turnStarts(threadId, new RegExp(`${RegExp.escape(text)}$`)),
  Story.projection(threadId, ({ providerThreads }) => {
    assert.lengthOf(providerThreads, 1);
    assert.equal(providerThreads[0]?.contextUsage?.usedTokens, usedTokens);
  }),
];

/** The running turn's requests measure `usedTokens`, and it ends. */
const measures = (threadId: ThreadId, usedTokens: number) => [
  Story.emit(Provider.turnRunning(threadId, usedTokens)),
  Story.emit(Provider.turnCompleted(threadId)),
];

describe("Fork: the context size a turn starts from on a Limbase thread", () => {
  it.effect("is unknown after a /compact, and measured again by the turn after it", () => {
    const t1 = Thread.ref("limbase-turn-start-usage");
    return story("limbase-turn-start-usage", "th_1")(
      Story.runningTurn(t1, "Work."),
      measures(t1, 210_055),
      startsFrom(t1, "More work.", 210_055),
      measures(t1, 230_000),

      unmeasuredCompact(t1),
      startsFrom(t1, "Go on.", undefined),
      measures(t1, 86_597),

      startsFrom(t1, "And on.", 86_597),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("stays the last measured one on a thread Limbase does not serve", () => {
    const t1 = Thread.ref("plain-turn-start-usage");
    return story("plain-turn-start-usage")(
      Story.runningTurn(t1, "Work."),
      measures(t1, 210_055),
      unmeasuredCompact(t1),
      startsFrom(t1, "Go on.", 210_055),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  // Without a size, T3 counts the whole history, which no window holds on a long Limbase thread, and
  // moves the thread to a fresh session.
  it.effect("survives a prompt Claude dropped, so the thread keeps its session", () => {
    const t1 = Thread.ref("limbase-dropped-prompt");
    return story("limbase-dropped-prompt", "th_1")(
      Story.runningTurn(t1, "Work."),
      Story.emit(Provider.assistantMessage(t1, "x".repeat(600_000))),
      measures(t1, 20_000),

      Story.when(Thread.send(t1, "Dropped.")),
      Story.turnStarts(t1, "Dropped."),
      Story.emit(Provider.turnFailed(t1, { message: "Limbase is down", promptDropped: true })),
      Story.emit(Provider.streamEnded(t1)),

      startsFrom(t1, "Again.", 20_000),
      Story.projection(t1, ({ providerThreads, contextHandoffs }) => {
        assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, `native:claude:${t1}`);
        assert.deepEqual(
          contextHandoffs.map((handoff) => handoff.strategy),
          ["delta_since_target_last_seen"],
        );
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });
});
