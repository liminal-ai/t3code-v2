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
    environment: {},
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
  return { harness, claude: fake.controller, limbaseThreadId, policyAfterTurn };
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
});
