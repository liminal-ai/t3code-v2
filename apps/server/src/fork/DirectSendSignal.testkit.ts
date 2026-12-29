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
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- calls the tools McpHttpServer registered and registers none.
import * as McpServer from "effect/ai/McpServer";
import * as Schema from "effect/Schema";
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
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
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

const layerHandlerExtras = Layer.mergeAll(
  // The orchestrator, its store and the command handler are real. The handler only needs these
  // two to exist.
  // oxlint-disable t3code/no-mock-soup-in-tests -- see above
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (effect) => effect }),
  Layer.mock(AnalyticsService.AnalyticsService)({ record: () => Effect.succeed(true) }),
  // oxlint-enable t3code/no-mock-soup-in-tests
);

export const makeLayer = (adapter = makeAdapter(), runEffectWorker = false) =>
  Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "direct-send-signal" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker },
    ),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the handler only needs it to exist.
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    layerHandlerExtras,
    ServerSettings.layerTest(),
    DocumentText.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-direct-send-signal-" }),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

/** The same server with the MCP tools an agent in the recipient thread reads other threads with. */
export const makeObserverLayer = (adapter: ProviderAdapter.ProviderAdapter["Service"]) =>
  Layer.mergeAll(McpHttpServer.layerOrchestratorToolkit, McpHttpServer.layerThreadToolkit).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provide(NodeServices.layer))),
    Layer.provideMerge(layerHandlerExtras),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "direct-send-signal-observer",
        prefix: "t3-direct-send-signal-observer-",
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
        runEffectWorker: true,
      }),
    ),
  );

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "observer", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "observer", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const callAsRecipient = Effect.fn(function* (name: string, args: Record<string, unknown>) {
  const server = yield* McpServer.McpServer;
  const result = yield* server.callTool({ name, arguments: args }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "observer",
      thread: {
        threadId: recipient,
        providerSessionId: "observer",
        providerInstanceId: instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );
  if (result.isError === true) return yield* Effect.die(new Error(`${name} was refused`));
  return result.structuredContent;
});

const ReadPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      messageId: Schema.NullOr(Schema.String),
      type: Schema.String,
      text: Schema.NullOr(Schema.String),
      textTruncated: Schema.Boolean,
      nextTextOffset: Schema.optional(Schema.Number),
      updatedAt: Schema.String,
    }),
  ),
  earlierPosition: Schema.optional(Schema.Number),
});
const QueueEntry = Schema.Struct({
  queuedRunId: Schema.String,
  messageId: Schema.String,
  sentAt: Schema.String,
  updatedAt: Schema.String,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QueuePage = Schema.Struct({
  items: Schema.Array(QueueEntry),
  nextCursor: Schema.NullOr(Schema.Number),
});

/** What the recipient's agent can see of `source`, through its supported tools and nothing else. */
export const observer = {
  history: Effect.fn(function* () {
    const items: Array<(typeof ReadPage.Type)["items"][number]> = [];
    let beforePosition: number | undefined;
    do {
      const page = yield* callAsRecipient("t3_thread_read", {
        threadId: source,
        limit: 2,
        ...(beforePosition === undefined ? {} : { beforePosition }),
      }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReadPage)));
      items.unshift(...page.items);
      beforePosition = page.earlierPosition;
    } while (beforePosition !== undefined);
    return items;
  }),
  wholeText: Effect.fn(function* (itemId: string) {
    let text = "";
    let textOffset: number | undefined = 0;
    while (textOffset !== undefined) {
      const page: typeof ReadPage.Type = yield* callAsRecipient("t3_thread_read", {
        threadId: source,
        itemId,
        textOffset,
      }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReadPage)));
      text += page.items[0]?.text ?? "";
      textOffset = page.items[0]?.nextTextOffset;
    }
    return text;
  }),
  queue: Effect.fn(function* () {
    const items: Array<typeof QueueEntry.Type> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: typeof QueuePage.Type = yield* callAsRecipient("t3_queue", {
        action: "list",
        threadId: source,
        limit: 1,
        cursor,
      }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(QueuePage)));
      items.push(...page.items);
      cursor = page.nextCursor;
    }
    return items;
  }),
  readQueued: (queuedRunId: string) =>
    callAsRecipient("t3_queue", { action: "read", threadId: source, queuedRunId }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(QueueEntry)),
    ),
};

type DispatchClient = Pick<
  RpcSession.RpcSession["client"],
  typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
>;

/** The web and mobile clients' own send, over a connection of either kind. */
export const sendsOver = Effect.fn(function* (client: DispatchClient) {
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
  const sendUnmarked = (id: string, text: string, input: Partial<StartThreadTurnInput> = {}) =>
    startThreadTurn({
      threadId: source,
      commandId: CommandId.make(`command:${id}`),
      message: { messageId: MessageId.make(id), role: "user", text, attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      ...input,
    }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
  /** As the web composer sends, and mobile's with its own `creationSource`. */
  const send = (id: string, text: string, input: Partial<StartThreadTurnInput> = {}) =>
    sendUnmarked(id, text, { sentFrom: "composer", ...input });
  return { send, sendUnmarked, dispatch: client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand] };
});

/** The clients' own send, over the server's real command handler. */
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
  return yield* sendsOver(client);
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
    limbaseCommand: "limbase",
    ...(capacity === undefined ? {} : { capacity }),
  });
  const read = (threadId: ThreadId) => threads.getThreadProjection(threadId);
  return { threads, signal, read, web: yield* connect(signal.observe, "web") };
});
