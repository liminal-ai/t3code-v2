// oxlint-disable t3code/no-mock-soup-in-tests -- the Limbase host's RPC client stands in for a Limbase server, which tests cannot run.
import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LimbaseCompaction, LimbaseCompactPolicy } from "@t3tools/contracts/fork/forkSettings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  ClaudeSdkFrames,
  makeFakeClaudeQueryRunner,
} from "../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import type * as ForkSettings from "./ForkSettings.ts";

const limbasePolicies = new Map<string, Array<LimbaseCompactPolicy>>();
/** The last record Limbase holds of each thread that has any. */
const limbaseCursors = new Map<string, string>();

vi.mock("@limbase/host-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@limbase/host-agent-sdk")>()),
  connectLimbase: async () => ({
    call: async (rpc: (client: unknown) => unknown) =>
      rpc({
        CreateThread: (input: { compactPolicy?: LimbaseCompactPolicy }) => {
          const threadId = `th_${limbasePolicies.size + 1}`;
          limbasePolicies.set(
            threadId,
            input.compactPolicy === undefined ? [] : [input.compactPolicy],
          );
          return { threadId, createdAt: 0 };
        },
        GetThread: ({ threadId }: { threadId: string }) => ({
          threadId,
          createdAt: 0,
          compactPolicy: limbasePolicies.get(threadId)?.at(-1),
        }),
        CaptureCursor: ({ threadId }: { threadId: string }) => {
          const durableThrough = limbaseCursors.get(threadId);
          return { viewRevision: 0, ...(durableThrough === undefined ? {} : { durableThrough }) };
        },
        SetCompactPolicy: (input: { threadId: string; compactPolicy: LimbaseCompactPolicy }) => {
          limbasePolicies.set(input.threadId, [
            ...(limbasePolicies.get(input.threadId) ?? []),
            input.compactPolicy,
          ]);
          return { threadId: input.threadId, createdAt: 0, compactPolicy: input.compactPolicy };
        },
      }),
    close: async () => {},
  }),
}));

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});
const OPUS: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-opus-4-6",
};

const makeLimbaseHome = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const limbaseHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-limbase-" });
  yield* fileSystem.makeDirectory(path.join(limbaseHome, "config"));
  yield* fileSystem.writeFileString(
    path.join(limbaseHome, "config", "membase.json"),
    JSON.stringify({ socketPath: path.join(limbaseHome, "limbase.sock") }),
  );
  return limbaseHome;
});

const openLimbaseThread = Effect.fn("LimbaseAdapterCompaction.open")(function* (
  forkSettings: ForkSettings.ForkSettingsStore["Service"],
  modelSelection: ModelSelection,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const fake = yield* makeFakeClaudeQueryRunner({ manual: true });
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: decodeClaudeSettings({ limbaseHome: yield* makeLimbaseHome }),
    environment: {
      CLAUDE_CONFIG_DIR: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" }),
    },
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-lb-" }),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    queryRunner: fake.runner,
    resolveSettings: NOOP_RESOLVE_SETTINGS,
    forkSettings,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make("thread-limbase-compaction"),
    providerSessionId: ProviderSessionId.make("provider-session-limbase-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const thread = yield* harness.ensureThread({ modelSelection, runtimePolicy });
  const limbaseThreadId = thread.currentProviderThread().nativeMetadata?.limbaseThreadId ?? "";
  const policyAfterTurn = Effect.fnUntraced(function* (
    ordinal: number,
    model: string,
    modelUsage: ClaudeSdk.SDKResultMessage["modelUsage"] = {},
  ) {
    yield* thread.startTurn(`Request ${ordinal}`, {
      providerTurnOrdinal: ordinal,
      modelSelection: { ...modelSelection, model },
    });
    yield* fake.controller.emitAndWait(ClaudeSdkFrames.result({ result: "Done.", modelUsage }));
    yield* harness.awaitMatchingEvent(
      () => harness.terminals().length >= ordinal,
      `terminal #${ordinal}`,
    );
    return limbasePolicies.get(limbaseThreadId)?.at(-1);
  });
  return { harness, thread, claude: fake.controller, limbaseThreadId, policyAfterTurn };
});

const reportedWindow = (model: string, contextWindow: number) => ({
  [model]: {
    inputTokens: 1,
    outputTokens: 1,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow,
    maxOutputTokens: 128_000,
  },
});

const NO_FORK_SETTINGS: ForkSettings.ForkSettingsStore["Service"] = {
  read: () => Effect.succeed({}),
  write: () => Effect.void,
  remove: () => Effect.void,
};

describe("Claude adapter on a Limbase thread whose session file is gone", () => {
  it.effect("resumes the session for the host to write from what Limbase holds", () =>
    Effect.gen(function* () {
      const { thread, claude, limbaseThreadId } = yield* openLimbaseThread(NO_FORK_SETTINGS, OPUS);
      limbaseCursors.set(limbaseThreadId, "claude:answer:turn_end");
      const { nativeThreadRef } = yield* thread.resume();
      yield* thread.startTurn("Go on", { providerTurnOrdinal: 1 });
      assert.isString(nativeThreadRef?.nativeId);
      assert.equal(claude.latestOptions()?.resume, nativeThreadRef?.nativeId);
      assert.isUndefined(claude.latestOptions()?.sessionId);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("leaves the history to a handoff when Limbase holds none, or an edit is waiting", () =>
    Effect.gen(function* () {
      const { harness, thread, limbaseThreadId } = yield* openLimbaseThread(NO_FORK_SETTINGS, OPUS);
      const refused = "ProviderAdapterResumeThreadError";
      assert.equal((yield* Effect.flip(thread.resume()))._tag, refused);
      limbaseCursors.set(limbaseThreadId, "claude:answer:turn_end");
      const row = thread.currentProviderThread();
      const edited = { ...row, nativeConversationHeadRef: row.nativeThreadRef };
      const waiting = harness.session.resumeThread({ providerThread: edited });
      assert.equal((yield* Effect.flip(waiting))._tag, refused);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );
});

describe("Claude adapter compaction on a Limbase thread", () => {
  it.effect("re-resolves the thread's compaction at each turn of its live session", () =>
    Effect.gen(function* () {
      let instance: LimbaseCompaction = {
        compactAt: { tokens: 700_000 },
        downTo: { tokens: 100_000 },
      };
      const { claude, limbaseThreadId, policyAfterTurn } = yield* openLimbaseThread(
        {
          read: (owner) =>
            Effect.succeed(owner.scope === "instance" ? { limbaseCompaction: instance } : {}),
          write: () => Effect.void,
          remove: () => Effect.void,
        },
        OPUS,
      );

      assert.deepEqual(yield* policyAfterTurn(1, "claude-opus-4-6"), {
        trigger: 700_000,
        target: 100_000,
      });
      instance = { compactAt: { percent: 60 }, downTo: { tokens: 100_000 } };
      assert.deepEqual(yield* policyAfterTurn(2, "claude-opus-4-6"), {
        trigger: 600_000,
        target: 100_000,
      });
      assert.deepEqual(yield* policyAfterTurn(3, "claude-sonnet-4-6"), {
        trigger: 120_000,
        target: 100_000,
      });
      assert.equal(claude.processCount(), 1);
      assert.deepEqual(claude.selectionWrites()[0], { model: "claude-sonnet-4-6" });
      assert.lengthOf(limbasePolicies.get(limbaseThreadId) ?? [], 3);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect(
    "applies the compaction only with a window Claude reported for the model it is on",
    () =>
      Effect.gen(function* () {
        const haiku = { ...OPUS, model: "claude-haiku-5-5[1m]" };
        const { harness, limbaseThreadId, policyAfterTurn } = yield* openLimbaseThread(
          {
            read: (owner) =>
              Effect.succeed(
                owner.scope === "thread"
                  ? { limbaseCompaction: { compactAt: { percent: 50 }, downTo: { percent: 15 } } }
                  : {},
              ),
            write: () => Effect.void,
            remove: () => Effect.void,
          },
          haiku,
        );
        const haikuWindow = reportedWindow("claude-haiku-5-5", 1_000_000);

        const createdWith = limbasePolicies.get(limbaseThreadId)?.at(-1);
        assert.deepEqual(
          yield* policyAfterTurn(1, haiku.model, haikuWindow),
          createdWith,
          "the window is unknown until a result",
        );
        assert.deepEqual(yield* policyAfterTurn(2, haiku.model, haikuWindow), {
          trigger: 500_000,
          target: 150_000,
        });
        assert.strictEqual(harness.session.getModelContextWindow?.(haiku), 1_000_000);
        const sent = limbasePolicies.get(limbaseThreadId)?.length;
        assert.deepEqual(
          yield* policyAfterTurn(3, "gateway-sonnet"),
          { trigger: 500_000, target: 150_000 },
          "a model that has reported no window keeps the policy Limbase holds",
        );
        assert.deepEqual(
          yield* policyAfterTurn(4, "gateway-sonnet", reportedWindow("gateway-sonnet", 400_000)),
          {
            trigger: 500_000,
            target: 150_000,
          },
        );
        assert.deepEqual(yield* policyAfterTurn(5, "gateway-sonnet"), {
          trigger: 200_000,
          target: 60_000,
        });
        assert.strictEqual(limbasePolicies.get(limbaseThreadId)?.length, (sent ?? 0) + 1);
      }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  const noSettings: ForkSettings.ForkSettingsStore["Service"] = {
    read: () => Effect.succeed({}),
    write: () => Effect.void,
    remove: () => Effect.void,
  };
  const usage = (input: number, cacheWrite: number, cacheRead: number, output = 1) => ({
    input_tokens: input,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
  });
  const requestStart = (id: string, measured: ReturnType<typeof usage>) =>
    ClaudeSdkFrames.streamDelta({ type: "message_start", message: { id, usage: measured } });
  /** What the thread was told of its context, in order: a usage's tokens, or a compaction's counts. */
  const contextLog = (harness: AdapterHarness.AdapterHarness) => {
    const log: Array<number | { id: string; before?: number; after?: number }> = [];
    for (const event of harness.events()) {
      if (event.type === "provider_turn.updated" && event.providerTurn.tokenUsage) {
        log.push(event.providerTurn.tokenUsage.usedTokens);
      }
      if (event.type === "turn_item.updated" && event.turnItem.type === "compaction") {
        const { id, beforeTokenCount: before, afterTokenCount: after } = event.turnItem;
        log.push({
          id,
          ...(before === undefined ? {} : { before }),
          ...(after === undefined ? {} : { after }),
        });
      }
    }
    return log;
  };
  const compactionId = (harness: AdapterHarness.AdapterHarness) =>
    harness.turnItems().find((item) => item.type === "compaction")?.id ?? "none";
  const usagesOf = (harness: AdapterHarness.AdapterHarness) =>
    harness
      .eventsOf("provider_turn.updated")
      .flatMap((event) => (event.providerTurn.tokenUsage ? [event.providerTurn.tokenUsage] : []));

  it.effect("sizes a compaction by the first request after it, never by Claude's estimate", () =>
    Effect.gen(function* () {
      const { harness, thread, claude } = yield* openLimbaseThread(noSettings, OPUS);
      yield* thread.startTurn("Work.");
      yield* claude.emitAndWait(requestStart("msg_before", usage(3, 1_000, 166_000)));
      yield* claude.emitAndWait(
        ClaudeSdkFrames.compactBoundary({
          trigger: "auto",
          pre_tokens: 167_577,
          post_tokens: 32_897,
        }),
      );
      // Everything Claude can still say about requests it made before the compaction.
      yield* claude.emitAndWait(
        ClaudeSdkFrames.streamDelta({
          type: "message_delta",
          delta: {},
          usage: usage(3, 1_000, 166_000, 500),
        }),
      );
      for (const messageId of ["msg_before", "msg_older"]) {
        yield* claude.emitAndWait(
          ClaudeSdkFrames.assistantText("Before.", { messageId, usage: usage(3, 1_000, 166_000) }),
        );
      }
      yield* claude.emitAndWait(requestStart("msg_before", usage(3, 1_000, 166_000)));

      yield* claude.emitAndWait(requestStart("msg_after", usage(2, 58_799, 27_795)));
      yield* claude.emitAndWait(
        ClaudeSdkFrames.streamDelta({
          type: "message_delta",
          delta: {},
          usage: { output_tokens: 700 },
        }),
      );
      yield* claude.emitAndWait(requestStart("msg_later", usage(2, 2_000, 86_594)));
      yield* claude.emitAndWait(ClaudeSdkFrames.result({ result: "Done." }));
      yield* harness.awaitMatchingEvent(() => harness.terminals().length >= 1, "terminal");

      const id = compactionId(harness);
      assert.deepEqual(contextLog(harness), [
        167_004,
        { id, before: 167_577 },
        86_597,
        { id, before: 167_577, after: 86_596 },
        87_296,
        88_597,
      ]);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("measures nothing from a message Claude started before the compaction", () =>
    Effect.gen(function* () {
      const { harness, thread, claude } = yield* openLimbaseThread(noSettings, OPUS);
      yield* thread.startTurn("Work.");
      yield* claude.emitAndWait(requestStart("msg_a", usage(3, 1_000, 150_000)));
      yield* claude.emitAndWait(requestStart("msg_b", usage(3, 1_000, 166_000)));
      yield* claude.emitAndWait(
        ClaudeSdkFrames.compactBoundary({
          trigger: "auto",
          pre_tokens: 167_577,
          post_tokens: 32_897,
        }),
      );
      const lateDelta = ClaudeSdkFrames.streamDelta({
        type: "message_delta",
        delta: {},
        usage: usage(3, 1_000, 150_000, 500),
      });
      yield* claude.emitAndWait(requestStart("msg_a", usage(3, 1_000, 150_000)));
      yield* claude.emitAndWait(lateDelta);

      yield* claude.emitAndWait(requestStart("msg_c", usage(2, 58_799, 27_795)));
      yield* claude.emitAndWait(
        ClaudeSdkFrames.assistantText("Before.", {
          messageId: "msg_b",
          usage: usage(3, 1_000, 166_000),
        }),
      );
      yield* claude.emitAndWait(requestStart("msg_a", usage(3, 1_000, 150_000)));
      yield* claude.emitAndWait(lateDelta);
      yield* claude.emitAndWait(ClaudeSdkFrames.result({ result: "Done." }));
      yield* harness.awaitMatchingEvent(() => harness.terminals().length >= 1, "terminal");

      const id = compactionId(harness);
      assert.deepEqual(contextLog(harness), [
        151_004,
        167_004,
        { id, before: 167_577 },
        86_597,
        { id, before: 167_577, after: 86_596 },
      ]);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("leaves a compaction no request followed without a size, then and in later turns", () =>
    Effect.gen(function* () {
      const { harness, thread, claude } = yield* openLimbaseThread(noSettings, OPUS);
      yield* thread.startTurn("/compact");
      yield* claude.emitAndWait(
        ClaudeSdkFrames.compactBoundary({ trigger: "manual", pre_tokens: 0, post_tokens: 118_980 }),
      );
      yield* claude.emitAndWait(
        ClaudeSdkFrames.result({
          result: "Compacted conversation.",
          localCommand: "compact",
          modelUsage: reportedWindow("claude-opus-4-6", 1_000_000),
        }),
      );
      yield* harness.awaitMatchingEvent(() => harness.terminals().length >= 1, "terminal #1");

      yield* thread.startTurn("Go on.", { providerTurnOrdinal: 2 });
      yield* claude.emitAndWait(requestStart("msg_after", usage(5, 61_440, 200_000)));
      yield* claude.emitAndWait(ClaudeSdkFrames.result({ result: "Done." }));
      yield* harness.awaitMatchingEvent(() => harness.terminals().length >= 2, "terminal #2");

      const id = compactionId(harness);
      assert.deepEqual(contextLog(harness), [{ id }, 261_446]);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect(
    "measures context against the window Claude reported, and the policy by the catalog",
    () =>
      Effect.gen(function* () {
        const { harness, thread, claude, limbaseThreadId } = yield* openLimbaseThread(
          {
            read: (owner) =>
              Effect.succeed(
                owner.scope === "instance"
                  ? {
                      limbaseCompaction: {
                        compactAt: { percent: 60 },
                        downTo: { tokens: 100_000 },
                      },
                    }
                  : {},
              ),
            write: () => Effect.void,
            remove: () => Effect.void,
          },
          OPUS,
        );
        for (const ordinal of [1, 2]) {
          yield* thread.startTurn(`Request ${ordinal}`, { providerTurnOrdinal: ordinal });
          yield* claude.emitAndWait(requestStart(`msg_${ordinal}`, usage(10, 0, 90_000)));
          yield* claude.emitAndWait(
            ClaudeSdkFrames.result({
              result: "Done.",
              modelUsage: reportedWindow("claude-opus-4-6", 400_000),
            }),
          );
          yield* harness.awaitMatchingEvent(
            () => harness.terminals().length >= ordinal,
            `terminal #${ordinal}`,
          );
        }
        assert.deepEqual(
          usagesOf(harness).map((reported) => reported.maxTokens),
          [1_000_000, 400_000, 400_000],
        );
        assert.deepEqual(limbasePolicies.get(limbaseThreadId)?.at(-1), {
          trigger: 600_000,
          target: 100_000,
        });
      }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );
});
