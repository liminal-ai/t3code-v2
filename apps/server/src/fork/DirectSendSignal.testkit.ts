import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  type ClientSurface,
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../../../../packages/client-runtime/src/connection/model.ts";
import * as EnvironmentSupervisor from "../../../../packages/client-runtime/src/connection/supervisor.ts";
import {
  type StartThreadTurnInput,
  startThreadTurn,
} from "../../../../packages/client-runtime/src/operations/commands.ts";
import type * as RpcSession from "../../../../packages/client-runtime/src/rpc/session.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as Ws from "../ws.ts";
import * as DirectSendSignal from "./DirectSendSignal.ts";

// Every message in these suites is made up.

export const projectId = ProjectId.make("project:signal");
export const source = ThreadId.make("thread:source");
export const unlisted = ThreadId.make("thread:unlisted");
export const recipient = ThreadId.make("thread:recipient");
export const elsewhere = ThreadId.make("thread:elsewhere");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
export const modelSelection = { instanceId, model: "gpt-5.4" };

export const makeAdapter = (
  openSession: ProviderAdapter.ProviderAdapter["Service"]["openSession"] = () => Effect.never,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession,
});

export const makeLayer = (adapter = makeAdapter(), runEffectWorker = false) =>
  Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "direct-send-signal" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker },
    ),
    // The orchestrator, its store and the command handler are real. The handler only needs these
    // three to exist.
    // oxlint-disable t3code/no-mock-soup-in-tests -- see above
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (effect) => effect }),
    Layer.mock(AnalyticsService.AnalyticsService)({ record: () => Effect.succeed(true) }),
    // oxlint-enable t3code/no-mock-soup-in-tests
    ServerSettings.layerTest(),
    DocumentText.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-direct-send-signal-" }),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

/** The web and mobile clients' own send, over the server's real command handler. */
export const connect = Effect.fn(function* (
  observe: DirectSendSignal.ObserveDirectSend,
  surface: ClientSurface | undefined,
) {
  const client = yield* RpcTest.makeClient(Ws.OrchestrationDispatchWsRpcGroup).pipe(
    Effect.provide(
      Ws.layerOrchestrationDispatchWsRpc({
        currentSession: {
          sessionId: AuthSessionId.make("session:test"),
          subject: "one-time-token",
          method: "browser-session-cookie",
          scopes: [AuthOrchestrationOperateScope],
        },
        clientAnalyticsProps: surface === undefined ? {} : { surface },
      }).pipe(
        Layer.provide(Layer.succeed(DirectSendSignal.DirectSendObserver, observe)),
        Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        Layer.merge(
          RpcInstrumentation.makeRpcInstrumentationLayer({ userAgent: undefined, surface }),
        ),
      ),
    ),
  );
  const session = { client } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("environment:test"),
      label: "Test",
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const send = (id: string, text: string, input: Partial<StartThreadTurnInput> = {}) =>
    startThreadTurn({
      threadId: source,
      commandId: CommandId.make(`command:${id}`),
      message: { messageId: MessageId.make(id), role: "user", text, attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      ...input,
    }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
  return { send, dispatch: client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand] };
});

export const createThreads = Effect.fn(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  for (const threadId of [source, unlisted, recipient, elsewhere]) {
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  }
  return threads;
});

/** Lets the server's own fibers run until `done`. Fails after five real seconds. */
export const untilEffect = <E, R>(done: Effect.Effect<boolean, E, R>) =>
  Effect.yieldNow.pipe(
    Effect.andThen(done),
    Effect.repeat({ until: (value) => value }),
    Effect.timeout("5 seconds"),
    TestClock.withLive,
  );
export const until = (done: () => boolean) => untilEffect(Effect.sync(done));

/** A Limbase that lists `source` and wakes nobody, except where a test says otherwise. */
export const limbase = (
  submit: DirectSendSignal.SignalClient["submit"] = () => Effect.succeed({ wake: null }),
  scope: DirectSendSignal.SignalClient["scope"] = Effect.succeed({
    sourceThreadIds: [source],
    recipientThreadId: recipient,
  }),
): DirectSendSignal.SignalClient => ({
  scope,
  submit: (send) => Effect.suspend(() => submit(send)),
});

export const start = Effect.fn(function* (
  client: DirectSendSignal.SignalClient,
  capacity?: number,
) {
  const threads = yield* createThreads();
  const signal = yield* DirectSendSignal.make({
    client,
    recipientThreadId: recipient,
    ...(capacity === undefined ? {} : { capacity }),
  });
  const read = (threadId: ThreadId) => threads.getThreadProjection(threadId);
  return { threads, signal, read, web: yield* connect(signal.observe, "web") };
});
