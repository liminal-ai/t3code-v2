import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { acpUnfinishedStopMessage } from "@t3tools/provider-acp/server/adapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import type { ProviderEventBuilder } from "../../testkit/story/ProviderEvents.ts";
import { Provider, Thread } from "../../testkit/story/Story.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import type { CommandBuilder, CommandContext } from "../../testkit/story/ThreadCommands.ts";
import { layer as alertLayer, ProviderRefusalAlert } from "./ProviderRefusalAlert.ts";

const RECIPIENT = Thread.ref("refusal-recipient");
const SOURCE = Thread.ref("refusal-source");
const REFUSAL =
  "Secret detail. This content was flagged for possible cybersecurity risk. Try again.";
const refused = (threadId: ThreadId) => Provider.turnFailed(threadId, { message: REFUSAL });

const makeServer = (
  driver: string,
  turns: Map<ThreadId, StubAdapter.StubTurn>,
  logs: Array<string>,
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    let ids = 0;
    const context: CommandContext = {
      orchestrator,
      defaultModel: { instanceId: ProviderInstanceId.make(driver), model: "gpt-test" },
      defaultProjectId: ProjectId.make("project:refusal-alert"),
      nextCommandId: (prefix) => CommandId.make(`${prefix}:${++ids}`),
      nextMessageId: (prefix) => MessageId.make(`${prefix}:${++ids}`),
    };

    const eventually = <A>(read: () => A | undefined) =>
      Effect.yieldNow.pipe(
        Effect.map(read),
        Effect.repeat({ until: (value) => value !== undefined }),
        Effect.map((value) => value!),
      );
    const dispatch = Effect.fnUntraced(function* (builder: CommandBuilder) {
      const { threadId, peerId } = builder;
      const command: OrchestrationV2ServerCommand =
        peerId === undefined
          ? yield* builder.build(context, threadId)
          : yield* builder.build(context, threadId, peerId);
      return yield* orchestrator.dispatch(command);
    });
    const eventOf = (threadId: ThreadId, matches: (event: OrchestrationV2DomainEvent) => boolean) =>
      threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.filter(({ event }) => matches(event)),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
    const messagesOf = (threadId: ThreadId) =>
      Effect.map(threads.getThreadProjection(threadId), ({ messages }) => messages);

    const endTurn = Effect.fnUntraced(function* (end: ProviderEventBuilder) {
      const { threadId } = end;
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      const turn = yield* eventually(() => {
        const started = turns.get(threadId);
        return started?.runId === runs.at(-1)?.id ? started : undefined;
      });
      for (const step of [Provider.turnRunning(threadId), end]) {
        const { events, ingested } = yield* step.build(turn, context);
        yield* Queue.offerAll(turn.session, events);
        yield* eventOf(threadId, ingested!);
      }
      return turn.runId;
    });
    const runTurn = (end: ProviderEventBuilder) =>
      dispatch(Thread.send(end.threadId, "Secret prompt")).pipe(Effect.andThen(endTurn(end)));

    const notices = Effect.map(messagesOf(RECIPIENT), (messages) =>
      messages.filter(({ text }) => text.startsWith("Automated notice from T3 Code.")),
    );
    const noticeOf = Effect.fnUntraced(function* (runId: RunId) {
      const names = ({ text }: { readonly text: string }) => text.includes(`(${runId})`);
      yield* eventOf(
        RECIPIENT,
        (event) => event.type === "message.updated" && names(event.payload),
      );
      const notice = (yield* notices).find(names);
      assert.isDefined(notice);
      return notice;
    });
    const alertLogsOf = (runId: RunId) =>
      logs
        .filter((line) => line.includes(`"runId":"${runId}"`))
        .map((line): unknown => JSON.parse(line)[0]);
    /**
     * Refuses a fresh thread's run. The watcher takes events in order, so its log for that run
     * shows that it has handled everything before it.
     */
    const watcherCaughtUp = Effect.gen(function* () {
      const sentinel = Thread.ref(`sentinel-${++ids}`);
      yield* dispatch(Thread.create(sentinel));
      const sentinelRun = yield* runTurn(refused(sentinel));
      yield* eventually(() => alertLogsOf(sentinelRun)[0]);
      return sentinelRun;
    });
    /** Every run the recipient was told about. */
    const noticedRuns = Effect.gen(function* () {
      const sentinelRun = yield* watcherCaughtUp;
      return (yield* notices)
        .map(({ text }) => /^Run: \d+ \((.+)\)$/mu.exec(text)?.[1])
        .filter((runId) => runId !== sentinelRun);
    });
    /** Core writes the failed run again when its checkpoint lands. */
    const settled = (threadId: ThreadId) =>
      eventOf(
        threadId,
        (event) =>
          event.type === "run.updated" &&
          event.payload.status === "failed" &&
          event.payload.checkpointId !== null,
      );
    /** Refuses the source's turn while its delegated child still runs. */
    const refuseWithOpenChild = Effect.gen(function* () {
      yield* dispatch(Thread.send(SOURCE, "Delegate it"));
      yield* dispatch(Thread.delegate(SOURCE, "Secret task"));
      const { subagents } = yield* threads.getThreadRecords(SOURCE, ["subagents"]);
      const runId = yield* endTurn(refused(SOURCE));
      yield* settled(SOURCE);
      return { runId, childThreadId: subagents[0]!.childThreadId! };
    });
    /** Ends the child, and waits until core has written the refused run again for it. */
    const endChild = Effect.fnUntraced(function* (childThreadId: ThreadId) {
      yield* endTurn(Provider.turnCompleted(childThreadId));
      yield* eventOf(
        SOURCE,
        (event) =>
          event.type === "run.updated" &&
          event.payload.status === "failed" &&
          DateTime.isGreaterThan(event.occurredAt, event.payload.completedAt!),
      );
    });
    const logged = (text: string) => eventually(() => logs.find((line) => line.includes(text)));

    yield* dispatch(Thread.create(RECIPIENT));
    yield* dispatch(Thread.create(SOURCE));
    return {
      threads,
      orchestrator,
      dispatch,
      eventOf,
      messagesOf,
      endTurn,
      runTurn,
      notices,
      noticeOf,
      watcherCaughtUp,
      noticedRuns,
      settled,
      refuseWithOpenChild,
      endChild,
      logged,
      alertLogsOf,
      logs,
    };
  });

const withServer = <A, E>(
  body: (
    server: Effect.Success<ReturnType<typeof makeServer>> & {
      readonly subscriptions: () => number;
      readonly afterRestart: (
        use: (watcher: ProviderRefusalAlert["Service"]) => Effect.Effect<void>,
      ) => Effect.Effect<void>;
    },
  ) => Effect.Effect<A, E, ProviderRefusalAlert | Scope.Scope>,
  {
    recipient = RECIPIENT,
    startsLater = false,
    driver = "pi",
  }: {
    readonly recipient?: string | null;
    readonly startsLater?: boolean;
    readonly driver?: string;
  } = {},
) => {
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const logs: Array<string> = [];
  let subscriptions = 0;
  const adapter = StubAdapter.make({
    key: driver,
    config: { driver },
    calls: {
      ...Calls.make(Quiescence.makeController().tracker),
      suspend: () => Effect.undefined,
    },
    turns,
  });
  const layerServer = ProviderReplayHarness.layerWithRegistry(
    { name: "provider-refusal-alert" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      settings: {
        providerInstances: { [adapter.instanceId]: { driver: adapter.driver, enabled: true } },
      },
    },
  );
  const layerCountedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
      ...threads,
      streamDomainEvents: Stream.suspend(() => {
        subscriptions += 1;
        return threads.streamDomainEvents;
      }),
    })),
  );
  const env = recipient === null ? {} : { T3CODE_PROVIDER_REFUSAL_ALERT_THREAD: recipient };
  const layerConfig = ConfigProvider.layer(ConfigProvider.fromEnv({ env }));
  return Effect.gen(function* () {
    const server = yield* makeServer(driver, turns, logs);
    if (!startsLater) yield* (yield* ProviderRefusalAlert).start();
    const layerRestarted = Layer.fresh(alertLayer).pipe(
      Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, server.threads)),
      Layer.provide(layerConfig),
    );
    return yield* body({
      ...server,
      subscriptions: () => subscriptions,
      afterRestart: (use) =>
        Effect.flatMap(ProviderRefusalAlert, use).pipe(Effect.provide(layerRestarted)),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      alertLayer.pipe(
        Layer.provide(layerCountedThreads),
        Layer.provideMerge(layerServer),
        Layer.provide(layerConfig),
        Layer.provideMerge(
          Logger.layer([Logger.make(({ message }) => logs.push(JSON.stringify(message)))], {
            mergeWithExisting: false,
          }),
        ),
      ),
    ),
  );
};

it.effect(
  "stores one pointer in the recipient thread for a refused turn, and none on a replay after a restart",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("90 minutes");
        const runId = yield* server.runTurn(refused(SOURCE));
        const notice = yield* server.noticeOf(runId);
        const errorItem = yield* server.eventOf(
          SOURCE,
          ({ type, payload }) =>
            type === "turn-item.updated" && payload.type === "error" && payload.runId === runId,
        );
        const failedRun = yield* server.eventOf(
          SOURCE,
          (event) => event.type === "run.updated" && event.payload.status === "failed",
        );
        assert.isBelow(errorItem.sequence, failedRun.sequence);
        assert.equal(
          notice.text,
          [
            "Automated notice from T3 Code. The user did not send this.",
            "A provider's safety check refused a turn.",
            `Thread: ${SOURCE}`,
            `Run: 1 (${runId})`,
            "Time: 1970-01-01T01:30:00.000Z",
            "Provider: pi (pi), model gpt-test",
            "Matched: openai-cyber",
          ].join("\n"),
        );
        assert.deepInclude(notice, { role: "user", createdBy: "agent", creationSource: "server" });

        yield* server.logged("provider refusal alert sent");
        yield* server.afterRestart((watcher) => watcher.handle(failedRun.event));
        assert.deepEqual(server.alertLogsOf(runId), [
          "provider refusal alert sent",
          "provider refusal alert sent",
        ]);
        assert.deepEqual(yield* server.noticedRuns, [runId]);
        assert.deepEqual(
          (yield* server.messagesOf(SOURCE)).map(({ text }) => text),
          ["Secret prompt"],
        );
        const alertLogs = server.logs.filter((line) => line.includes("provider refusal"));
        assert.isNotEmpty(alertLogs);
        assert.notInclude(alertLogs.join("\n"), "Secret");
      }),
    ),
);

it.effect(
  "sends one notice for a streak, and a fresh one after a turn that ended another way",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const first = yield* server.runTurn(refused(SOURCE));
        yield* server.runTurn(refused(SOURCE));
        yield* server.runTurn(Provider.turnCompleted(SOURCE));
        const afterCompleted = yield* server.runTurn(refused(SOURCE));
        yield* server.runTurn(Provider.turnFailed(SOURCE, { message: "The server had an error." }));
        const afterOtherFailure = yield* server.runTurn(refused(SOURCE));
        assert.deepEqual(yield* server.noticedRuns, [first, afterCompleted, afterOtherFailure]);
      }),
    ),
);

it.effect("sends nothing for a refusal that settled before the watcher started", () =>
  withServer(
    (server) =>
      Effect.gen(function* () {
        yield* server.runTurn(refused(SOURCE));
        yield* server.settled(SOURCE);
        yield* (yield* ProviderRefusalAlert).start();
        assert.deepEqual(yield* server.noticedRuns, []);
      }),
    { startsLater: true },
  ),
);

it.effect.each([
  { age: "10 minutes", reported: true },
  { age: "11 minutes", reported: false },
] as const)(
  "when core writes a run again $age after an unreported refusal, reports it: $reported",
  ({ age, reported }) =>
    withServer(
      (server) =>
        Effect.gen(function* () {
          const { runId, childThreadId } = yield* server.refuseWithOpenChild;
          yield* TestClock.adjust(age);
          yield* (yield* ProviderRefusalAlert).start();
          yield* server.endChild(childThreadId);
          assert.deepEqual(yield* server.noticedRuns, reported ? [runId] : []);
        }),
      { startsLater: true },
    ),
);

it.effect("sends no second notice when core writes a refused run again within ten minutes", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const { runId, childThreadId } = yield* server.refuseWithOpenChild;
      yield* server.noticeOf(runId);
      yield* TestClock.adjust("5 minutes");
      yield* server.endChild(childThreadId);
      assert.deepEqual(yield* server.noticedRuns, [runId]);
    }),
  ),
);

it.effect.each([
  { log: "provider refusal alert sent", refusedThread: SOURCE, archived: false },
  { log: "provider refusal alert not delivered", refusedThread: SOURCE, archived: true },
  {
    log: "provider refusal alert's own recipient was refused",
    refusedThread: RECIPIENT,
    archived: false,
  },
])(
  'logs "$log" once when core writes the refused run again for its checkpoint',
  ({ log, refusedThread, archived }) =>
    withServer((server) =>
      Effect.gen(function* () {
        if (archived) yield* server.dispatch(Thread.archive(RECIPIENT));
        const runId = yield* server.runTurn(refused(refusedThread));
        yield* server.settled(refusedThread);
        yield* server.watcherCaughtUp;
        assert.deepEqual(server.alertLogsOf(runId), [log]);
      }),
    ),
);

it.effect.each([
  {
    setting: "a readable thread",
    recipient: RECIPIENT,
    log: ["provider refusal alert is on", { recipientThreadId: RECIPIENT }],
  },
  {
    setting: "the encoded id from the browser's URL",
    recipient: encodeURIComponent(RECIPIENT),
    log: [
      "provider refusal alert's recipient could not be read",
      {
        recipientThreadId: encodeURIComponent(RECIPIENT),
        error: "OrchestratorProjectionError",
      },
    ],
  },
])("logs at start whether it can read $setting", ({ recipient, log }) =>
  withServer(
    (server) =>
      Effect.gen(function* () {
        yield* server.logged(recipient);
        assert.deepEqual(
          server.logs.map((line) => JSON.parse(line)).filter(([, ids]) => ids?.recipientThreadId),
          [log],
        );
      }),
    { recipient },
  ),
);

it.effect("still sends a notice when the recipient could not be read at start", () => {
  const recipient = Thread.ref("created-later");
  return withServer(
    (server) =>
      Effect.gen(function* () {
        yield* server.logged("recipient could not be read");
        yield* server.dispatch(Thread.create(recipient));
        const runId = yield* server.runTurn(refused(SOURCE));
        yield* server.logged("provider refusal alert sent");
        const [notice] = yield* server.messagesOf(recipient);
        assert.include(notice?.text, `(${runId})`);
      }),
    { recipient },
  );
});

it.effect("sends nothing for a usage limit, a plain provider error or a generic ACP refusal", () =>
  withServer((server) =>
    Effect.gen(function* () {
      for (const failure of [
        { message: "Usage limit reached.", class: "usage_limit" },
        { message: "The server had an error.", class: "provider_error" },
        { message: acpUnfinishedStopMessage("refusal")!, code: "refusal" },
      ] as const) {
        yield* server.runTurn(Provider.turnFailed(SOURCE, failure));
      }
      assert.deepEqual(yield* server.noticedRuns, []);
    }),
  ),
);

it.effect(
  "names the matched row, and none of the failure's text, when Claude's safeguards flag",
  () =>
    withServer(
      (server) =>
        Effect.gen(function* () {
          const runId = yield* server.runTurn(
            Provider.turnFailed(SOURCE, {
              message: "API Error: Example 9.1's safeguards flagged this message. Secret detail.",
              code: "api_error",
            }),
          );
          assert.equal(
            (yield* server.noticeOf(runId)).text,
            [
              "Automated notice from T3 Code. The user did not send this.",
              "A provider's safety check refused a turn.",
              `Thread: ${SOURCE}`,
              `Run: 1 (${runId})`,
              "Time: 1970-01-01T00:00:00.000Z",
              "Provider: claudeAgent (claudeAgent), model gpt-test",
              "Matched: claude-safeguard-flag",
            ].join("\n"),
          );
        }),
      { driver: "claudeAgent" },
    ),
);

it.effect("sends nothing for an ordinary Claude failure", () =>
  withServer(
    (server) =>
      Effect.gen(function* () {
        yield* server.runTurn(
          Provider.turnFailed(SOURCE, {
            message: "API Error: Connection error.",
            code: "api_error",
          }),
        );
        assert.deepEqual(yield* server.noticedRuns, []);
      }),
    { driver: "claudeAgent" },
  ),
);

it.effect("sends no further notice for the notice's own turn or a refusal in the recipient", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const runId = yield* server.runTurn(refused(SOURCE));
      yield* server.noticeOf(runId);
      yield* server.endTurn(Provider.turnCompleted(RECIPIENT));
      assert.deepEqual(yield* server.noticedRuns, [runId]);

      // The sentinel's notice left a turn running in the recipient, which this refuses.
      yield* server.endTurn(refused(RECIPIENT));
      yield* server.logged("own recipient was refused");
      assert.lengthOf(yield* server.notices, 2);
    }),
  ),
);

it.effect.each([null, "", "  "])("subscribes to nothing with the recipient set to %j", (unset) =>
  withServer(
    (server) =>
      Effect.gen(function* () {
        yield* server.logged("provider refusal alert is off");
        yield* server.runTurn(refused(SOURCE));
        assert.equal(server.subscriptions(), 0);
        assert.isEmpty(yield* server.notices);
      }),
    { recipient: unset },
  ),
);

it.effect.each([
  {
    state: "is archived",
    recipient: RECIPIENT,
    error: "ThreadManagementThreadArchivedError",
  },
  {
    state: "does not exist",
    recipient: Thread.ref("never-created"),
    error: "OrchestratorProjectionError",
  },
])("sends nothing and logs $error when the recipient $state", ({ recipient, error }) =>
  withServer(
    (server) =>
      Effect.gen(function* () {
        yield* server.dispatch(Thread.archive(RECIPIENT));
        const runId = yield* server.runTurn(refused(SOURCE));
        const log = yield* server.logged("provider refusal alert not delivered");
        assert.deepEqual(JSON.parse(log), [
          "provider refusal alert not delivered",
          {
            threadId: SOURCE,
            runId,
            recipientThreadId: recipient,
            signatureId: "openai-cyber",
            error,
          },
        ]);
        assert.equal(server.subscriptions(), 1);
        assert.isEmpty(yield* server.messagesOf(RECIPIENT));
      }),
    { recipient },
  ),
);

it.effect("names the parent thread when a delegated child is refused", () =>
  withServer((server) =>
    Effect.gen(function* () {
      yield* server.dispatch(Thread.send(SOURCE, "Delegate it"));
      yield* server.dispatch(Thread.delegate(SOURCE, "Secret task"));
      const { subagents } = yield* server.threads.getThreadRecords(SOURCE, ["subagents"]);
      const childThreadId = subagents[0]!.childThreadId!;
      const childRun = yield* server.endTurn(refused(childThreadId));
      const notice = yield* server.noticeOf(childRun);
      assert.include(notice.text, `\nThread: ${childThreadId}\nParent thread: ${SOURCE}\nRun: `);

      const linkedChild = ThreadId.make("thread:linked-child");
      yield* server.orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:linked-child"),
        threadId: linkedChild,
        projectId: ProjectId.make("project:refusal-alert"),
        title: "Linked child",
        modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "gpt-test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: { sessionId: "session:peer", label: "Laptop", access: "full-access" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:laptop"),
          threadId: ThreadId.make("thread:laptop-parent"),
          title: "Parent on the laptop",
        },
      });
      const linkedRun = yield* server.runTurn(refused(linkedChild));
      const linkedNotice = yield* server.noticeOf(linkedRun);
      assert.include(
        linkedNotice.text,
        "\nParent thread: thread:laptop-parent (environment environment:laptop)\n",
      );
      assert.deepEqual(yield* server.noticedRuns, [childRun, linkedRun]);
    }),
  ),
);
