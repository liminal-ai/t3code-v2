// oxlint-disable t3code/no-mock-soup-in-tests -- fork suite written before upstream banned mocks in new tests (#53201), like the suites upstream allowlists.
import {
  createSdkMcpServer,
  type Options,
  type query as sdkQuery,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { ForkSettingsError, type LimbaseCompaction } from "@t3tools/contracts/fork/forkSettings";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import hostPackage from "@limbase/host-agent-sdk/package.json" with { type: "json" };
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Limbase from "./Limbase.ts";

const created: unknown[] = [];
const held = new Map<
  string,
  { readonly trigger: number; readonly target: number; readonly cold?: "off" }
>();
const policiesSet: Array<{
  readonly threadId: string;
  readonly trigger: number;
  readonly target: number;
}> = [];
const threadsRead: string[] = [];
/** The host entry of each rollback the fake service made. */
const rolledBack: unknown[] = [];

/** What one fake service holds. As in Limbase, an alias names one thread for ever. */
interface FakeService {
  readonly aliases: Map<string, string>;
  readonly created: Set<string>;
  /** The prompts captured, each as `<thread id> <text>`. */
  readonly prompts: string[];
}
const services = new Map<string, FakeService>();

/** A fail-out the host reports, as the real host does from the hook that failed. */
let failOut: { readonly where: string; readonly what: string } | undefined;
/** Reports `failOut` where a fake SDK stream holds `"failOut"`, instead of as the host starts. */
let failOutLater = false;
let reportFailOut: () => void = () => {};
/** Settles once the caller has read a `result`, as T3 does before it sends the next prompt. */
let resultRead: Promise<void> = Promise.resolve();
let markResultRead: () => void = () => {};

vi.mock("@limbase/host-agent-sdk", async (original) => {
  const actual = await original<typeof import("@limbase/host-agent-sdk")>();
  // The host ends a step at once only for its own error class, which its package does not export.
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const hostRequire = createRequire(
    createRequire(import.meta.url).resolve("@limbase/host-agent-sdk/package.json"),
  );
  const { LimbaseCallError } = (await import(
    pathToFileURL(hostRequire.resolve("@limbase/contract/host")).href
  )) as { readonly LimbaseCallError: new (tag: string, rejected: boolean) => Error };
  return {
    ...actual,
    createAgentSdkHost: (options: Parameters<typeof actual.createAgentSdkHost>[0]) => {
      const report = () => {
        if (failOut !== undefined)
          options.onEvent?.({
            kind: "failOut",
            hook: "PostToolBatch",
            ms: 0,
            retriedMs: 0,
            ...failOut,
          } as never);
      };
      if (failOutLater) reportFailOut = report;
      else report();
      return actual.createAgentSdkHost(options);
    },
    // The fake service answers each call with its value, which `call` resolves to.
    connectLimbase: async (socketPath: string) => {
      const service: FakeService = { aliases: new Map(), created: new Set(), prompts: [] };
      services.set(socketPath, service);
      return {
        service,
        call: async (rpc: (client: unknown) => unknown) =>
          rpc({
            CreateThread: (payload: unknown) => {
              created.push(payload);
              const threadId = `th_${created.length}`;
              service.created.add(threadId);
              return { threadId, createdAt: 0 };
            },
            RegisterAlias: ({ threadId, alias }: { threadId: string; alias: string }) => {
              const bound = service.aliases.get(alias);
              if (bound !== undefined && bound !== threadId)
                throw new LimbaseCallError("AliasBoundToOtherThread", true);
              service.aliases.set(alias, threadId);
              return { alias, threadId, currentAlias: alias };
            },
            GetThread: ({ threadId }: { threadId: string }) => {
              threadsRead.push(threadId);
              return {
                threadId,
                createdAt: 0,
                ...(held.has(threadId) ? { compactPolicy: held.get(threadId) } : {}),
              };
            },
            SetCompactPolicy: ({
              threadId,
              compactPolicy,
            }: {
              threadId: string;
              compactPolicy: { trigger: number; target: number };
            }) => {
              held.set(threadId, compactPolicy);
              policiesSet.push({ threadId, ...compactPolicy });
              return { threadId, createdAt: 0, compactPolicy };
            },
          }),
        close: async () => {},
      };
    },
    // A thread the service created holds nothing yet. Any other's capture ends at its second turn,
    // whose answer is `assistant-2`.
    threadCalls: (...args: Parameters<typeof actual.threadCalls>) => {
      const { service } = args[0] as unknown as { readonly service: FakeService };
      const threadId = args[1];
      return {
        ...actual.threadCalls(...args),
        open: async () => ({}),
        cursor: async () => ({
          viewRevision: 0,
          ...(service.created.has(threadId)
            ? {}
            : { durableThrough: "claude:assistant-2:turn_end" }),
        }),
        capture: async (records: ReadonlyArray<{ readonly event: unknown }>) => {
          for (const { event } of records) {
            const { eventKind, payload } = event as {
              readonly eventKind: string;
              readonly payload?: { readonly text?: string };
            };
            if (eventKind === "user_prompt") service.prompts.push(`${threadId} ${payload?.text}`);
          }
          return { answers: records.map(() => ({ _tag: "admitted" })), viewRevision: 0 };
        },
        rollBack: async (entry: string) => {
          rolledBack.push(entry);
          return { _tag: "rolledBack", viewRevision: 1, through: "claude:assistant-1:turn_end" };
        },
      };
    },
  };
});

const decodeSettings = Schema.decodeUnknownSync(ClaudeSettings);

const limbaseHome = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "limbase-home-" });
  yield* fileSystem.makeDirectory(path.join(home, "config"));
  yield* fileSystem.writeFileString(
    path.join(home, "config", "membase.json"),
    JSON.stringify({ socketPath: path.join(home, "run", "limbase.sock") }),
  );
  return home;
});

const providerThread = (
  nativeMetadata?: OrchestrationV2ProviderThread["nativeMetadata"],
): OrchestrationV2ProviderThread =>
  ({
    id: ProviderThreadId.make("provider-thread:limbase-test"),
    nativeThreadRef: { driver: "claudeAgent", nativeId: "session-1", strength: "strong" },
    ...(nativeMetadata === undefined ? {} : { nativeMetadata }),
  }) as OrchestrationV2ProviderThread;

/** An SDK whose query records its options and streams `messages`. */
const fakeSdk = (messages: ReadonlyArray<SDKMessage | "failOut">) => {
  const opened: Options[] = [];
  const query = (({ options }: { options?: Options }) => {
    opened.push(options ?? {});
    return Object.assign(
      (async function* () {
        for (const message of messages) {
          if (message !== "failOut") yield message;
          else {
            await resultRead;
            reportFailOut();
          }
        }
      })(),
      { close: () => {} },
    );
  }) as unknown as typeof sdkQuery;
  return { opened, sdk: { query, createSdkMcpServer } };
};

const init = (version: string) =>
  ({
    type: "system",
    subtype: "init",
    session_id: "session-1",
    claude_code_version: version,
    plugins: [{ name: "limbase", path: "/tmp/limbase-plugin" }],
  }) as SDKMessage;

const drain = async (stream: AsyncIterable<SDKMessage>) => {
  const seen: SDKMessage[] = [];
  for await (const message of stream) {
    seen.push(message);
    if (message.type === "result") markResultRead();
  }
  return seen;
};

const prompts = (async function* () {})();

const done = { type: "result", subtype: "success", is_error: false, result: "Done." } as SDKMessage;

/** An SDK that submits each prompt to its hooks, as the CLI does, and answers it unless one stops it. */
const submittingSdk = {
  createSdkMcpServer,
  query: (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) =>
    Object.assign(
      (async function* () {
        yield init(Limbase.TESTED_CLAUDE_CODE);
        for await (const message of prompt) {
          let stopped: string | undefined;
          for (const hook of (options?.hooks?.UserPromptSubmit ?? []).flatMap((m) => m.hooks)) {
            const output = (await hook(
              {
                hook_event_name: "UserPromptSubmit",
                prompt: message.message.content,
                cwd: "/work/app",
              } as never,
              undefined,
              { signal: new AbortController().signal },
            )) as { readonly continue?: boolean; readonly stopReason?: string };
            if (output.continue === false) stopped = output.stopReason;
          }
          yield stopped === undefined
            ? done
            : ({ ...done, result: `Operation stopped by hook: ${stopped}` } as SDKMessage);
        }
      })(),
      { close: () => {} },
    )) as unknown as typeof sdkQuery,
};

/** Sends one prompt on a row in a new query, as T3 does after a reset or a restart, and gives its errors. */
const sendOn = Effect.fn("sendOn")(function* (
  settings: ClaudeSettings,
  row: OrchestrationV2ProviderThread,
  text: string,
) {
  const hosted = yield* Limbase.queryFor(settings, row, undefined, submittingSdk);
  const prompt = (async function* () {
    yield {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    } as SDKUserMessage;
  })();
  const seen = yield* Effect.promise(() => drain(hosted!({ prompt, options: {} })));
  return seen.flatMap((m) => (m.type === "result" && m.subtype !== "success" ? m.errors : []));
});

/** A Limbase instance, its fake service, and a new thread's row. The rollback service keeps the row's id. */
const editFirst = Effect.gen(function* () {
  const home = yield* limbaseHome;
  const settings = decodeSettings({ limbaseHome: home });
  const newThread = Limbase.ensureThread({
    settings,
    existing: undefined,
    title: undefined,
    cwd: null,
    compaction: undefined,
  }).pipe(Effect.map(({ nativeMetadata }) => providerThread(nativeMetadata)));
  const resetRow = (reset: OrchestrationV2ProviderThread) =>
    Limbase.threadAfterReset({ settings, reset, cwd: null }).pipe(
      Effect.map(({ nativeMetadata }) => providerThread(nativeMetadata)),
    );
  const row = yield* newThread;
  const path = yield* Path.Path;
  const service = services.get(path.join(home, "run", "limbase.sock"))!;
  return { settings, service, row, newThread, resetRow };
});

const threadOf = (row: OrchestrationV2ProviderThread) => row.nativeMetadata!.limbaseThreadId!;

const setsOn = (threadId: string) =>
  policiesSet
    .filter((set) => set.threadId === threadId)
    .map(({ trigger, target }) => ({ trigger, target }));

const compaction = (
  overrides: Partial<{
    thread: LimbaseCompaction;
    instance: LimbaseCompaction;
    model: string;
    contextWindow: () => number | null;
  }> = {},
): Limbase.Compaction => ({
  settings: Effect.succeed({ thread: overrides.thread ?? {}, instance: overrides.instance ?? {} }),
  model: overrides.model ?? "claude-opus-4-6",
  claudeContextWindow: overrides.contextWindow ?? (() => 1_000_000),
});

it.layer(NodeServices.layer)("Limbase", (it) => {
  it.effect("leaves a thread on a plain instance untouched", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({});
      const before = created.length;
      assert.deepEqual(
        yield* Limbase.ensureThread({
          settings,
          existing: undefined,
          title: "t",
          cwd: "/w",
          compaction: compaction(),
        }),
        {},
      );
      assert.equal(yield* Limbase.queryFor(settings, providerThread(), compaction()), undefined);
      assert.equal(created.length, before);
    }),
  );

  it.effect("gives a thread one Limbase thread with the compact policy, and keeps it", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      const before = created.length;
      const seeded = compaction({ instance: Limbase.FIXED_COMPACTION_BEFORE_SETTINGS });
      const first = yield* Limbase.ensureThread({
        settings,
        existing: providerThread(),
        title: "Fix the build",
        cwd: "/work/app",
        compaction: seeded,
      });
      assert.equal(created.length, before + 1);
      assert.deepEqual(created.at(-1), {
        title: "Fix the build",
        cwd: "/work/app",
        compactPolicy: { trigger: 700_000, target: 100_000 },
      });
      const limbaseThreadId = first.nativeMetadata?.limbaseThreadId;
      assert.isDefined(limbaseThreadId);
      // A fresh native session on the same row, as upstream's resume fallback makes, keeps it.
      const again = yield* Limbase.ensureThread({
        settings,
        existing: providerThread(first.nativeMetadata),
        title: "Fix the build",
        cwd: "/work/app",
        compaction: seeded,
      });
      assert.equal(again.nativeMetadata?.limbaseThreadId, limbaseThreadId);
      assert.equal(created.length, before + 1);
    }),
  );

  it.effect("fails with the home it could not read", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: "/nonexistent/limbase-home" });
      const error = yield* Effect.flip(
        Limbase.ensureThread({
          settings,
          existing: undefined,
          title: undefined,
          cwd: null,
          compaction: compaction(),
        }),
      );
      assert.equal(
        error.message,
        "Limbase: could not reach the Limbase home /nonexistent/limbase-home",
      );
    }),
  );

  it.effect(
    "runs a Limbase thread's query through the host, which compacts through its plugin",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
        const { opened, sdk } = fakeSdk([init(Limbase.TESTED_CLAUDE_CODE)]);
        const hosted = yield* Limbase.queryFor(
          settings,
          providerThread({ limbaseThreadId: "th_1" }),
          compaction(),
          sdk,
        );
        assert.isDefined(hosted);
        const seen = yield* Effect.promise(() =>
          drain(
            hosted!({
              prompt: prompts,
              options: {
                sessionId: "session-1",
                env: { PATH: "/bin" },
                settings: { showThinkingSummaries: true },
                mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
              },
            }),
          ),
        );
        assert.deepEqual(
          seen.map((message) => message.type),
          ["system"],
        );
        const options = opened[0]!;
        assert.equal(options.sessionId, "session-1");
        assert.equal(options.env?.PATH, "/bin");
        assert.isUndefined(options.env?.DISABLE_COMPACT);
        assert.equal(options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "1000000");
        assert.isString(options.env?.LIMBASE_HOST_SOCKET);
        assert.deepEqual(options.settings, {
          showThinkingSummaries: true,
          autoCompactEnabled: true,
        });
        assert.deepEqual(
          options.plugins?.map((plugin) => plugin.type),
          ["local"],
        );
        assert.deepEqual(Object.keys(options.mcpServers ?? {}).toSorted(), ["limbase", "t3-code"]);
        assert.includeMembers(Object.keys(options.hooks ?? {}), [
          "PostToolBatch",
          "UserPromptSubmit",
          "PreCompact",
        ]);
      }),
  );

  it.effect(
    "opens a Limbase instance's query with the host's compact window, not the instance's",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({
          limbaseHome: yield* limbaseHome,
          autoCompactWindow: "100000",
        });
        const { opened, sdk } = fakeSdk([init(Limbase.TESTED_CLAUDE_CODE)]);
        const hosted = yield* Limbase.queryFor(
          settings,
          providerThread({ limbaseThreadId: "th_1" }),
          compaction(),
          sdk,
        );
        const options = makeClaudeQueryOptions({
          modelSelection: { instanceId: ProviderInstanceId.make("claudeLimbase"), model: "sonnet" },
          nativeThreadId: "session-1",
          resume: false,
          cwd: "/work/app",
          settings,
          toolSearchOverride: "true",
        });
        yield* Effect.promise(() => drain(hosted!({ prompt: prompts, options })));
        const cli = opened[0]!;
        const cliSettings = cli.settings as Exclude<Options["settings"], string>;
        assert.equal(cli.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "1000000");
        assert.isUndefined(cliSettings?.autoCompactWindow);
        assert.isUndefined(cliSettings?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
        assert.equal(cliSettings?.env?.ENABLE_TOOL_SEARCH, "true");
      }),
  );

  it.effect(
    "fails a step that Limbase stopped with the host's reason, at a prompt and at a tool boundary",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
        const result = (text: string, terminal?: string) =>
          ({
            type: "result",
            subtype: "success",
            is_error: false,
            result: text,
            ...(terminal === undefined ? {} : { terminal_reason: terminal }),
          }) as SDKMessage;
        const reason =
          "limbase: stopped at convex: the step's records were not saved within the retry window";
        const run = (messages: ReadonlyArray<SDKMessage>) =>
          Effect.gen(function* () {
            const hosted = yield* Limbase.queryFor(
              settings,
              providerThread({ limbaseThreadId: "th_1" }),
              compaction(),
              fakeSdk(messages).sdk,
            );
            return yield* Effect.promise(() => drain(hosted!({ prompt: prompts, options: {} })));
          });
        const failed: Partial<SDKMessage> = {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [reason],
        };
        failOut = {
          where: "convex",
          what: "the step's records were not saved within the retry window",
        };
        const atPrompt = yield* run([
          result(`Operation stopped by hook: ${reason}`),
          result("Done."),
        ]);
        const atBatch = yield* run([result("", "hook_stopped"), result("Done.")]);
        failOut = undefined;
        const ordinary = yield* run([result("", "hook_stopped")]);
        assert.deepInclude(atPrompt[0], failed);
        assert.deepEqual(atPrompt[1], result("Done."));
        assert.deepInclude(atBatch[0], failed);
        assert.deepEqual(atBatch[1], result("Done."));
        assert.deepEqual(ordinary[0], result("", "hook_stopped"));
      }),
  );

  it.effect(
    "tells the user which edit gets past a step Limbase failed in a query an edit opened",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
        const stopped = (reason: string) =>
          ({
            type: "result",
            subtype: "success",
            is_error: false,
            result: `Operation stopped by hook: ${reason}`,
          }) as SDKMessage;
        const done = {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Done.",
        } as SDKMessage;
        /** The errors of each failed `result`, for a step failed at `where` with `what`. */
        const shown = (where: string, what: string, place: boolean, ranFirst = false) =>
          Effect.gen(function* () {
            failOut = { where, what };
            failOutLater = ranFirst;
            resultRead = new Promise<void>((resolve) => (markResultRead = resolve));
            const reason = `limbase: stopped at ${where}: ${what}`;
            const hosted = yield* Limbase.queryFor(
              settings,
              providerThread({ limbaseThreadId: "th_1" }),
              compaction(),
              fakeSdk(ranFirst ? [done, "failOut", stopped(reason)] : [stopped(reason)]).sdk,
            );
            const seen = yield* Effect.promise(() =>
              drain(
                hosted!({
                  prompt: prompts,
                  options: place ? { resume: "session-1", resumeSessionAt: "assistant-1" } : {},
                }),
              ),
            );
            failOut = undefined;
            failOutLater = false;
            return seen.flatMap((m) =>
              m.type === "result" && m.subtype !== "success" ? m.errors : [],
            );
          });
        const notOpened = "the thread did not open within the retry window";
        assert.deepEqual(yield* shown("view", "rollback refused: anchor", true), [
          "limbase: stopped at view: rollback refused: anchor. Edit an earlier message to go on.",
        ]);
        assert.deepEqual(yield* shown("view", "rollback refused: overBound", true), [
          "limbase: stopped at view: rollback refused: overBound. Edit an earlier message to go on.",
        ]);
        assert.deepEqual(yield* shown("view", "rollback refused: failed", true), [
          "limbase: stopped at view: rollback refused: failed. Edit the message again to retry.",
        ]);
        assert.deepEqual(yield* shown("capture", notOpened, true), [
          `limbase: stopped at capture: ${notOpened}. Edit the message again to retry.`,
        ]);
        // A plain query's outage, and one after a step already ran from the place, say what they did.
        assert.deepEqual(yield* shown("capture", notOpened, false), [
          `limbase: stopped at capture: ${notOpened}`,
        ]);
        assert.deepEqual(yield* shown("capture", notOpened, true, true), [
          `limbase: stopped at capture: ${notOpened}`,
        ]);
      }),
  );

  it.effect("warns only when the CLI is not the one the Limbase host was tested with", () => {
    const warnings: unknown[] = [];
    const logger = Logger.make(({ message, logLevel }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      for (const running of [Limbase.TESTED_CLAUDE_CODE, "2.0.0"]) {
        const { sdk } = fakeSdk([init(running)]);
        const hosted = yield* Limbase.queryFor(
          settings,
          providerThread({ limbaseThreadId: "th_1" }),
          compaction(),
          sdk,
        );
        yield* Effect.promise(() => drain(hosted!({ prompt: prompts, options: {} })));
      }
      yield* Effect.yieldNow;
      assert.deepEqual(warnings, [
        ["limbase.claude-code-version", { running: "2.0.0", tested: Limbase.TESTED_CLAUDE_CODE }],
      ]);
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect(
    "rolls the Limbase thread back to the place an edit pins, and the CLI never sees it",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
        const { opened, sdk } = fakeSdk([init(Limbase.TESTED_CLAUDE_CODE)]);
        const hosted = yield* Limbase.queryFor(
          settings,
          providerThread({ limbaseThreadId: "th_1" }),
          compaction(),
          sdk,
        );
        const before = rolledBack.length;
        yield* Effect.promise(() =>
          drain(
            hosted!({
              prompt: prompts,
              options: { resume: "session-1", resumeSessionAt: "assistant-1", cwd: "/work/app" },
            }),
          ),
        );
        assert.deepEqual(rolledBack.slice(before), ["assistant-1"]);
        assert.equal(opened[0]?.resumeSessionAt, undefined);
        assert.equal(opened[0]?.resume, undefined);
      }),
  );

  it.effect("gives a reset row a new Limbase thread when the old row had one", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      const before = created.length;
      const reset = yield* Limbase.threadAfterReset({
        settings,
        reset: providerThread({ limbaseThreadId: "th_1" }),
        cwd: "/work/app",
      });
      assert.equal(created.length, before + 1);
      assert.deepEqual(created.at(-1), { cwd: "/work/app" });
      assert.notEqual(reset.nativeMetadata?.limbaseThreadId, "th_1");
      assert.isDefined(reset.nativeMetadata?.limbaseThreadId);
      // A thread that began before its instance had a home stays plain.
      assert.deepEqual(
        yield* Limbase.threadAfterReset({ settings, reset: providerThread(), cwd: "/work/app" }),
        {},
      );
      assert.equal(created.length, before + 1);
    }),
  );

  it.effect(
    "runs the next prompt on the new Limbase thread after an edit of the first message",
    () =>
      Effect.gen(function* () {
        const { settings, service, row, resetRow } = yield* editFirst;
        assert.deepEqual(yield* sendOn(settings, row, "ALPHA"), []);
        const reset = yield* resetRow(row);
        assert.deepEqual(yield* sendOn(settings, reset, "DELTA only"), []);
        assert.deepEqual(service.prompts, [
          `${threadOf(row)} ALPHA`,
          `${threadOf(reset)} DELTA only`,
        ]);
        assert.equal(service.aliases.get(`claude:${row.id}`), threadOf(row));
      }),
  );

  it.effect("gives each edit of the first message its own alias, and keeps the earlier ones", () =>
    Effect.gen(function* () {
      const { settings, service, row, resetRow } = yield* editFirst;
      yield* sendOn(settings, row, "ALPHA");
      const first = yield* resetRow(row);
      yield* sendOn(settings, first, "BRAVO");
      const second = yield* resetRow(first);
      assert.deepEqual(yield* sendOn(settings, second, "CHARLIE"), []);
      assert.deepEqual(
        [...service.aliases],
        [
          [`claude:${row.id}`, threadOf(row)],
          [`claude:${row.id}:${threadOf(first)}`, threadOf(first)],
          [`claude:${row.id}:${threadOf(second)}`, threadOf(second)],
        ],
      );
      assert.equal(new Set([row, first, second].map(threadOf)).size, 3);
      assert.equal(service.prompts.at(-1), `${threadOf(second)} CHARLIE`);
    }),
  );

  it.effect("keeps refusing a row reset without an alias until its first message is edited", () =>
    Effect.gen(function* () {
      const { settings, service, row, newThread, resetRow } = yield* editFirst;
      yield* sendOn(settings, row, "ALPHA");
      const stuck = yield* newThread;
      const refused = [
        "limbase: stopped at capture: the thread did not open: AliasBoundToOtherThread",
      ];
      assert.deepEqual(yield* sendOn(settings, stuck, "BRAVO"), refused);
      assert.deepEqual(yield* sendOn(settings, stuck, "BRAVO"), refused);
      assert.deepEqual([...service.aliases], [[`claude:${row.id}`, threadOf(row)]]);
      assert.deepEqual(service.prompts, [`${threadOf(row)} ALPHA`]);

      const reset = yield* resetRow(stuck);
      assert.deepEqual(yield* sendOn(settings, reset, "DELTA"), []);
      assert.equal(service.prompts.at(-1), `${threadOf(reset)} DELTA`);
      assert.equal(service.aliases.get(`claude:${row.id}`), threadOf(row));
    }),
  );

  it.effect("keeps a reset row's alias when its native session starts over", () =>
    Effect.gen(function* () {
      const { settings, service, row, resetRow } = yield* editFirst;
      yield* sendOn(settings, row, "ALPHA");
      const reset = yield* resetRow(row);
      yield* sendOn(settings, reset, "BRAVO");
      const { nativeMetadata } = yield* Limbase.ensureThread({
        settings,
        existing: { ...reset, nativeThreadRef: null },
        title: undefined,
        cwd: null,
        compaction: undefined,
      });
      const restarted = providerThread(nativeMetadata);
      assert.deepEqual(restarted, reset);
      assert.equal(service.created.size, 2);
      assert.deepEqual(yield* sendOn(settings, restarted, "CHARLIE"), []);
    }),
  );

  it.effect("opens a thread that was never reset under its row's id", () =>
    Effect.gen(function* () {
      const { settings, service, row } = yield* editFirst;
      assert.deepEqual(row.nativeMetadata, { limbaseThreadId: threadOf(row) });
      assert.deepEqual(yield* sendOn(settings, row, "ALPHA"), []);
      assert.deepEqual([...service.aliases], [[`claude:${row.id}`, threadOf(row)]]);
    }),
  );

  it.effect("runs the host that vendor/limbase/pin.json names, with its standard profile", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pin = JSON.parse(
        yield* fileSystem.readFileString(
          yield* path.fromFileUrl(new URL("../../../../vendor/limbase/pin.json", import.meta.url)),
        ),
      ) as { readonly version: string; readonly sourceSha: string };
      assert.deepEqual(
        { version: hostPackage.version, commit: hostPackage.limbase.commit },
        { version: pin.version, commit: pin.sourceSha },
      );
      // The standard trigger is past a 200k window, so Limbase compacts at its hard limit and T3 still applies it.
      const resolved = Limbase.resolveCompaction({
        thread: {},
        instance: {},
        model: "claude-sonnet-4-5",
        contextWindow: 200_000,
      });
      assert.deepEqual(resolved.policy, { trigger: 400_000, target: 120_000 });
      assert.deepEqual(
        resolved.problems.map(({ severity, message }) => ({ severity, message })),
        [
          {
            severity: "warning",
            message:
              "400k is past the model's 200k window, so Limbase compacts at its hard limit, 184k.",
          },
        ],
      );
    }),
  );

  it.effect("gives a new Limbase thread the policy its settings resolve to", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      const createdWith = (resolveFrom: Limbase.Compaction) =>
        Effect.gen(function* () {
          yield* Limbase.ensureThread({
            settings,
            existing: undefined,
            title: undefined,
            cwd: null,
            compaction: resolveFrom,
          });
          return (created.at(-1) as { readonly compactPolicy?: unknown }).compactPolicy;
        });
      assert.deepEqual(yield* createdWith(compaction()), { trigger: 700_000, target: 120_000 });
      assert.deepEqual(
        yield* createdWith(
          compaction({ model: "claude-sonnet-4-5", contextWindow: () => 200_000 }),
        ),
        { trigger: 400_000, target: 120_000 },
      );
      assert.deepEqual(
        yield* createdWith(compaction({ model: "claude-haiku-4-5", contextWindow: () => 200_000 })),
        { trigger: 85_000, target: 42_000 },
      );
      assert.deepEqual(
        yield* createdWith(
          compaction({
            thread: { compactAt: { percent: 50 } },
            instance: { compactAt: { tokens: 800_000 }, downTo: { tokens: 90_000 } },
          }),
        ),
        { trigger: 500_000, target: 90_000 },
      );
      assert.isUndefined(yield* createdWith(compaction({ contextWindow: () => null })));
    }),
  );

  it.effect("sets a Limbase thread's policy at query open only when it changed", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      const open = (resolveFrom: Limbase.Compaction) =>
        Effect.gen(function* () {
          const hosted = yield* Limbase.queryFor(
            settings,
            providerThread({ limbaseThreadId: "th_policy" }),
            resolveFrom,
            fakeSdk([]).sdk,
          );
          yield* Effect.promise(() => drain(hosted!({ prompt: prompts, options: {} })));
        });
      const seeded = { instance: Limbase.FIXED_COMPACTION_BEFORE_SETTINGS };
      yield* open(compaction(seeded));
      yield* open(compaction(seeded));
      assert.deepEqual(setsOn("th_policy"), [{ trigger: 700_000, target: 100_000 }]);
      yield* open(compaction({ ...seeded, thread: { downTo: { tokens: 150_000 } } }));
      assert.deepEqual(setsOn("th_policy"), [
        { trigger: 700_000, target: 100_000 },
        { trigger: 700_000, target: 150_000 },
      ]);
    }),
  );

  it.effect("replaces a held policy whose tokens match but whose cold return was changed", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      held.set("th_cold", { trigger: 700_000, target: 100_000, cold: "off" });
      const hosted = yield* Limbase.queryFor(
        settings,
        providerThread({ limbaseThreadId: "th_cold" }),
        compaction({ instance: Limbase.FIXED_COMPACTION_BEFORE_SETTINGS }),
        fakeSdk([]).sdk,
      );
      yield* Effect.promise(() => drain(hosted!({ prompt: prompts, options: {} })));
      assert.deepEqual(setsOn("th_cold"), [{ trigger: 700_000, target: 100_000 }]);
      assert.deepEqual(held.get("th_cold"), { trigger: 700_000, target: 100_000 });
    }),
  );

  it.effect("waits for the CLI to report the model's window before it sets the policy", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      let reported: number | null = null;
      const hosted = yield* Limbase.queryFor(
        settings,
        providerThread({ limbaseThreadId: "th_window" }),
        compaction({ model: "claude-unlisted", contextWindow: () => reported }),
        fakeSdk([done, done]).sdk,
      );
      const stream = hosted!({ prompt: prompts, options: {} });
      const iterator = stream[Symbol.asyncIterator]();
      yield* Effect.promise(() => iterator.next());
      assert.deepEqual(setsOn("th_window"), []);
      reported = 200_000;
      yield* Effect.promise(async () => {
        while (!(await iterator.next()).done);
      });
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          assert.deepEqual(setsOn("th_window"), [{ trigger: 400_000, target: 120_000 }]),
        ),
      );
    }),
  );

  it.effect("sets a live session's policy at a turn, and calls Limbase only when it changed", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
      const thread = providerThread({ limbaseThreadId: "th_turns" });
      const turn = (resolveFrom: Limbase.Compaction) =>
        Limbase.applyTurnPolicy(settings, thread, resolveFrom);
      const seeded = { instance: Limbase.FIXED_COMPACTION_BEFORE_SETTINGS };
      held.set("th_turns", { trigger: 700_000, target: 100_000 });
      const reads = () => threadsRead.filter((threadId) => threadId === "th_turns").length;

      yield* turn(compaction(seeded));
      yield* turn(compaction(seeded));
      assert.equal(reads(), 1, "only the first turn T3 sees reads Limbase");
      assert.deepEqual(setsOn("th_turns"), []);

      yield* turn(
        compaction({ instance: { compactAt: { percent: 60 }, downTo: { tokens: 100_000 } } }),
      );
      assert.deepEqual(setsOn("th_turns"), [{ trigger: 600_000, target: 100_000 }]);

      yield* Limbase.applyPolicy(settings, "th_turns", { trigger: 600_000, target: 150_000 });
      const readsAfterSave = reads();
      yield* turn(
        compaction({
          instance: { compactAt: { percent: 60 } },
          thread: { downTo: { tokens: 150_000 } },
        }),
      );
      assert.equal(reads(), readsAfterSave, "a turn after a thread's save has nothing to send");

      yield* turn(compaction({ ...seeded, contextWindow: () => null }));
      assert.equal(reads(), readsAfterSave, "a turn with an unknown window waits");
      assert.deepEqual(setsOn("th_turns"), [
        { trigger: 600_000, target: 100_000 },
        { trigger: 600_000, target: 150_000 },
      ]);
    }),
  );

  it.effect(
    "leaves the policy Limbase holds when a guard refuses the settings or they cannot be read",
    () =>
      Effect.gen(function* () {
        const settings = decodeSettings({ limbaseHome: yield* limbaseHome });
        held.set("th_kept", { trigger: 700_000, target: 100_000 });
        const open = (resolveFrom: Limbase.Compaction) =>
          Effect.gen(function* () {
            const hosted = yield* Limbase.queryFor(
              settings,
              providerThread({ limbaseThreadId: "th_kept" }),
              resolveFrom,
              fakeSdk([init(Limbase.TESTED_CLAUDE_CODE)]).sdk,
            );
            return yield* Effect.promise(() => drain(hosted!({ prompt: prompts, options: {} })));
          });
        const refusedSettings = compaction({
          instance: { compactAt: { tokens: 140_000 } },
          thread: { downTo: { tokens: 150_000 } },
        });
        const unreadableSettings = {
          ...compaction(),
          settings: Effect.fail(new ForkSettingsError({ message: "the store is down" })),
        };
        const refused = yield* open(refusedSettings);
        const unreadable = yield* open(unreadableSettings);
        for (const resolveFrom of [refusedSettings, unreadableSettings]) {
          yield* Limbase.applyTurnPolicy(
            settings,
            providerThread({ limbaseThreadId: "th_kept" }),
            resolveFrom,
          );
        }
        assert.lengthOf(refused, 1);
        assert.lengthOf(unreadable, 1);
        assert.deepEqual(setsOn("th_kept"), []);
        assert.deepEqual(held.get("th_kept"), { trigger: 700_000, target: 100_000 });
      }),
  );

  it("keeps upstream's background compaction off Limbase instances and threads", () => {
    const plain = decodeSettings({});
    const limbase = decodeSettings({ limbaseHome: "/home/test/.limbase" });
    assert.isTrue(Limbase.allowsBackgroundCompaction(plain));
    assert.isTrue(Limbase.allowsBackgroundCompaction(plain, providerThread()));
    assert.isFalse(Limbase.allowsBackgroundCompaction(limbase));
    assert.isFalse(Limbase.allowsBackgroundCompaction(limbase, providerThread()));
    assert.isFalse(
      Limbase.allowsBackgroundCompaction(plain, providerThread({ limbaseThreadId: "th_1" })),
    );
  });

  it("resumes a stopped Limbase thread with a prompt, and a plain one natively", () => {
    const input = (nativeMetadata?: { readonly limbaseThreadId: string }) =>
      ({
        providerThread: providerThread(nativeMetadata),
        messageId: "message-resume",
      }) as unknown as Parameters<typeof Limbase.resumeTurnInput>[0];
    const plain = Limbase.resumeTurnInput(input());
    assert.equal(plain.resume, true);
    assert.equal(plain.message.text, "");
    const limbase = Limbase.resumeTurnInput(input({ limbaseThreadId: "th_1" }));
    assert.isUndefined(limbase.resume);
    assert.deepEqual(
      [limbase.message.messageId, limbase.message.text],
      ["message-resume", "Continue where you left off."],
    );
  });
});
