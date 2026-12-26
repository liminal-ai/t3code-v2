import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ArtifactError,
  FORK_ARTIFACTS_WS_METHODS,
  type ArtifactEvent,
  type ArtifactSummary,
} from "@t3tools/contracts/fork/artifacts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as RpcHttp from "../../rpc/http.ts";
import type { RpcSession } from "../../rpc/session.ts";

const M = FORK_ARTIFACTS_WS_METHODS;
const isArtifactError = Schema.is(ArtifactError);

const FULL_SCOPES = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
];

export const artifactSummary = (
  projectId: ProjectId,
  path: string,
  overrides: Partial<ArtifactSummary> = {},
): ArtifactSummary => {
  const key = `art_${path.replace(/\W/g, "_")}`;
  const kind = path.endsWith(".html") ? "html" : path.endsWith(".png") ? "image" : "markdown";
  return {
    key,
    artifactId: key,
    projectId,
    path,
    folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
    title: path,
    description: null,
    kind,
    mimeType: kind === "html" ? "text/html" : kind === "image" ? "image/png" : "text/markdown",
    sizeBytes: 10,
    updatedAt: "2026-12-24T12:00:00.000Z",
    revision: "rev-1",
    viewerPath: `/artifacts/${projectId}/${path}?id=${key}`,
    directPath: `/api/artifacts/direct/${projectId}/${path}?id=${key}`,
    ...overrides,
  };
};

export interface ArtifactsEnvironmentFixture {
  readonly id: EnvironmentId;
  readonly scopes?: ReadonlyArray<string>;
  /** The connection the artifacts client sees; a bearer one by default. */
  readonly authorization?: PreparedConnection["httpAuthorization"];
  /** Each project's library on this environment. */
  readonly libraries?: Readonly<Record<string, ReadonlyArray<ArtifactSummary>>>;
  /** The most items the server answers in one page. */
  readonly pageSize?: number;
  /** Starts with no session until `connect`; connected by default. */
  readonly connected?: boolean;
  /**
   * Advertises `forkArtifactsSubscribeReady` and sends `ready` to a subscribe that asks for it.
   * False plays an older server, which does neither. True by default.
   */
  readonly supportsSubscribeReady?: boolean;
  /** Each session's `initialConfig` ends interrupted, as when its attempt is torn down. */
  readonly interruptsInitialConfig?: boolean;
}

export interface ServerCall {
  readonly environmentId: EnvironmentId;
  readonly method: string;
  readonly input: Record<string, unknown>;
}

export interface FetchCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

interface FakeSession {
  readonly session: RpcSession;
  /** Opens when the session's `forkArtifacts.subscribe` stream starts. */
  readonly subscribed: Deferred.Deferred<void>;
  /** Each open `forkArtifacts.subscribe` stream on the session. */
  readonly events: Set<Queue.Queue<ArtifactEvent, RpcClientError.RpcClientError>>;
}

/** What the server holds for an environment, kept across its sessions. */
interface FakeServer {
  readonly fixture: ArtifactsEnvironmentFixture;
  readonly libraries: Map<string, ArtifactSummary[]>;
  /** Answers each `forkArtifacts.list` with this error while set. */
  readonly listFailure: Ref.Ref<ArtifactError | null>;
  /** While set, a subscribe waits here before it listens, as a slow `PubSub.subscribe` does. */
  readonly subscribeGate: Ref.Ref<Deferred.Deferred<void> | null>;
  /** How many subscribes from here on fail with a transport error before they listen. */
  readonly subscribeFailures: Ref.Ref<number>;
  /** How many subscribe streams have started listening, over every session. */
  readonly listening: SubscriptionRef.SubscriptionRef<number>;
  current: FakeSession | null;
}

const transportLost = () =>
  new RpcClientError.RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) });

/**
 * Environments whose sessions answer `forkArtifacts.*` from in-memory libraries, with each
 * session's events under the test's control and every request recorded. A library lives on the
 * environment's server, so it outlasts a reconnect.
 */
export const makeArtifactsHarness = Effect.fn("TestForkArtifacts.makeHarness")(function* (
  fixtures: ReadonlyArray<ArtifactsEnvironmentFixture>,
  respond: (url: string, init: RequestInit | undefined) => Response = () =>
    new Response(null, { status: 404 }),
) {
  const calls = yield* SubscriptionRef.make<ReadonlyArray<ServerCall>>([]);
  const fetchCalls: FetchCall[] = [];
  const connections = new Map<EnvironmentId, PreparedConnection | null>();
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const sessionRefs = new Map<
    EnvironmentId,
    SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>
  >();
  const servers = new Map<EnvironmentId, FakeServer>();
  const sessionsByHost = new Map<string, ReadonlyArray<string>>();

  const makeSession = Effect.fn("TestForkArtifacts.makeSession")(function* (server: FakeServer) {
    const { fixture, libraries } = server;
    const supportsReady = fixture.supportsSubscribeReady !== false;
    const subscribed = yield* Deferred.make<void>();
    const events = new Set<Queue.Queue<ArtifactEvent, RpcClientError.RpcClientError>>();
    const record = (method: string, input: Record<string, unknown>) =>
      SubscriptionRef.update(calls, (all) => [
        ...all,
        { environmentId: fixture.id, method, input },
      ]);
    const find = (input: Record<string, unknown>) =>
      libraries.get(String(input.projectId))?.find((item) => item.key === input.key);
    const answer =
      (method: string, reply: (input: Record<string, unknown>) => unknown) =>
      (input: Record<string, unknown>) =>
        record(method, input).pipe(
          Effect.andThen(Ref.get(server.listFailure)),
          Effect.flatMap((listFailure) =>
            Effect.suspend(() => {
              const value = method === M.list && listFailure !== null ? listFailure : reply(input);
              return isArtifactError(value) ? Effect.fail(value) : Effect.succeed(value);
            }),
          ),
        );
    const notFound = () => new ArtifactError({ code: "not_found", message: "Not found." });
    const replace = (input: Record<string, unknown>, next: ArtifactSummary) =>
      libraries.set(
        String(input.projectId),
        (libraries.get(String(input.projectId)) ?? []).map((item) =>
          item.key === next.key ? next : item,
        ),
      );
    const client = {
      [M.list]: answer(M.list, (input) => {
        const status = input.status ?? "active";
        const items = (libraries.get(String(input.projectId)) ?? []).filter(
          (item) => status === "all" || (item.archivedAt !== undefined) === (status === "archived"),
        );
        const size = Math.min(Number(input.limit), fixture.pageSize ?? Infinity);
        const start = input.cursor === undefined ? 0 : Number(input.cursor);
        const end = start + size;
        return {
          items: items.slice(start, end),
          nextCursor: end < items.length ? String(end) : null,
          totalCount: items.length,
        };
      }),
      [M.get]: answer(M.get, (input) => {
        const artifact = find(input);
        if (artifact === undefined) return notFound();
        return {
          artifact,
          revision: artifact.revision,
          ...(input.includeContent === false ? {} : { content: `# ${artifact.title}` }),
        };
      }),
      [M.deliveryGrant]: answer(M.deliveryGrant, (input) => {
        const artifact = find(input);
        if (artifact === undefined) return notFound();
        return {
          relativeUrl: `/api/artifacts/serve/token-${artifact.key}/${artifact.path}`,
          expiresAt: "2026-12-24T12:15:00.000Z",
          entryFileName: artifact.path,
        };
      }),
      [M.create]: answer(M.create, (input) => {
        const created = artifactSummary(
          ProjectId.make(String(input.projectId)),
          String(input.path),
        );
        libraries.set(String(input.projectId), [
          ...(libraries.get(String(input.projectId)) ?? []),
          created,
        ]);
        return created;
      }),
      [M.update]: answer(M.update, (input) => {
        const artifact = find(input);
        if (artifact === undefined) return notFound();
        if (input.expectedRevision !== undefined && input.expectedRevision !== artifact.revision) {
          return new ArtifactError({
            code: "revision_conflict",
            message: "The artifact changed since it was read.",
            currentRevision: artifact.revision,
          });
        }
        return artifact;
      }),
      [M.archive]: answer(M.archive, (input) => {
        const artifact = find(input);
        if (artifact === undefined) return notFound();
        const archived = { ...artifact, archivedAt: "2026-12-25T12:00:00.000Z" };
        replace(input, archived);
        return archived;
      }),
      [M.unarchive]: answer(M.unarchive, (input) => {
        const artifact = find(input);
        if (artifact === undefined) return notFound();
        const { archivedAt: _archivedAt, ...active } = artifact;
        const path = typeof input.toPath === "string" ? input.toPath : artifact.path;
        const taken = libraries
          .get(String(input.projectId))
          ?.some((item) => item.archivedAt === undefined && item.path === path);
        if (taken) {
          return new ArtifactError({ code: "already_exists", message: `${path} already exists.` });
        }
        const restored = { ...active, path };
        replace(input, restored);
        return restored;
      }),
      [M.subscribe]: (input: Record<string, unknown>) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* record(M.subscribe, input);
            const gate = yield* Ref.get(server.subscribeGate);
            if (gate !== null) yield* Deferred.await(gate);
            if (
              (yield* Ref.getAndUpdate(server.subscribeFailures, (n) => Math.max(0, n - 1))) > 0
            ) {
              return yield* transportLost();
            }
            const queue = yield* Effect.acquireRelease(
              Queue.unbounded<ArtifactEvent, RpcClientError.RpcClientError>().pipe(
                Effect.tap((queue) => Effect.sync(() => events.add(queue))),
              ),
              (queue) => Effect.sync(() => events.delete(queue)),
            );
            if (supportsReady && input.includeReady === true) {
              yield* Queue.offer(queue, { type: "ready" });
            }
            yield* SubscriptionRef.update(server.listening, (count) => count + 1);
            yield* Deferred.succeed(subscribed, undefined);
            return Stream.fromQueue(queue);
          }),
        ),
    };
    const initialConfig = fixture.interruptsInitialConfig
      ? Effect.interrupt
      : Effect.succeed({
          environment: {
            capabilities: supportsReady ? { forkArtifactsSubscribeReady: true } : {},
          },
        });
    return {
      session: { client, closed: Effect.never, initialConfig } as unknown as RpcSession,
      subscribed,
      events,
    } satisfies FakeSession;
  });

  for (const fixture of fixtures) {
    const host = `${fixture.id}.example.test`;
    sessionsByHost.set(host, fixture.scopes ?? FULL_SCOPES);
    const target = new PrimaryConnectionTarget({
      environmentId: fixture.id,
      label: fixture.id,
      httpBaseUrl: `https://${host}`,
      wsBaseUrl: `wss://${host}`,
    });
    const prepared: PreparedConnection = {
      environmentId: fixture.id,
      label: fixture.id,
      httpBaseUrl: `https://${host}`,
      socketUrl: `wss://${host}/ws`,
      httpAuthorization: { _tag: "Bearer", token: `bearer-${fixture.id}` },
      target,
    };
    // Session state always loads over the bearer: a DPoP session needs the relay's signer, which
    // the harness does not have, so only the client sees `authorization`.
    connections.set(
      fixture.id,
      fixture.authorization === undefined
        ? prepared
        : { ...prepared, httpAuthorization: fixture.authorization },
    );
    const server: FakeServer = {
      fixture,
      libraries: new Map(
        Object.entries(fixture.libraries ?? {}).map(([projectId, items]) => [
          projectId,
          [...items],
        ]),
      ),
      listFailure: yield* Ref.make<ArtifactError | null>(null),
      subscribeGate: yield* Ref.make<Deferred.Deferred<void> | null>(null),
      subscribeFailures: yield* Ref.make(0),
      listening: yield* SubscriptionRef.make(0),
      current: null,
    };
    servers.set(fixture.id, server);
    if (fixture.connected !== false) server.current = yield* makeSession(server);
    const sessionRef = yield* SubscriptionRef.make(Option.fromNullishOr(server.current?.session));
    sessionRefs.set(fixture.id, sessionRef);
    supervisors.set(
      fixture.id,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: sessionRef,
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    );
  }

  const supervisorOf = (environmentId: EnvironmentId) => supervisors.get(environmentId)!;
  const sessionState = (scopes: ReadonlyArray<string>) =>
    ({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "t3_session",
      },
      scopes,
      permissions: scopes,
    }) as AuthSessionState;
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisorOf(environmentId),
    );
  const deliveryPauses = new Map<
    EnvironmentId,
    { readonly held: Deferred.Deferred<void>; readonly resume: Deferred.Deferred<void> }
  >();
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisorOf(environmentId),
    ).pipe(
      Stream.tap(() =>
        Effect.suspend(() => {
          const pause = deliveryPauses.get(environmentId);
          if (pause === undefined) return Effect.void;
          deliveryPauses.delete(environmentId);
          return Deferred.succeed(pause.held, undefined).pipe(
            Effect.andThen(Deferred.await(pause.resume)),
          );
        }),
      ),
    );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        return Response.json(sessionState(sessionsByHost.get(url.host) ?? []));
      }),
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    return respond(url, init);
  }) as typeof globalThis.fetch;

  const callsTo = (environmentId: EnvironmentId, method: string) =>
    SubscriptionRef.get(calls).pipe(
      Effect.map((all) =>
        all.filter((call) => call.environmentId === environmentId && call.method === method),
      ),
    );

  return {
    runtime,
    registry,
    fetch,
    fetchCalls,
    getConnection: (environmentId: EnvironmentId) => connections.get(environmentId) ?? null,
    callsTo,
    /** Waits until the environment has had `count` calls to `method`. */
    awaitCalls: (environmentId: EnvironmentId, method: string, count: number) =>
      SubscriptionRef.changes(calls).pipe(
        Stream.filter(
          (all) =>
            all.filter((call) => call.environmentId === environmentId && call.method === method)
              .length >= count,
        ),
        Stream.runHead,
      ),
    /** Waits until the environment's current session has its event stream open. */
    subscribed: (environmentId: EnvironmentId) =>
      Deferred.await(servers.get(environmentId)!.current!.subscribed),
    /** Waits until `count` subscribe streams, over every session, have started listening. */
    awaitListening: (environmentId: EnvironmentId, count: number) =>
      SubscriptionRef.changes(servers.get(environmentId)!.listening).pipe(
        Stream.filter((listening) => listening >= count),
        Stream.runHead,
      ),
    emit: (environmentId: EnvironmentId, event: ArtifactEvent) =>
      Effect.forEach(servers.get(environmentId)!.current?.events ?? [], (queue) =>
        Queue.offer(queue, event),
      ),
    /**
     * Adds an artifact on the server, as another client would, and announces it to every stream
     * listening now. A stream not yet listening misses the announcement.
     */
    createOnServer: Effect.fn("TestForkArtifacts.createOnServer")(function* (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      path: string,
      overrides: Partial<ArtifactSummary> = {},
    ) {
      const server = servers.get(environmentId)!;
      const created = artifactSummary(projectId, path, overrides);
      server.libraries.set(projectId, [...(server.libraries.get(projectId) ?? []), created]);
      yield* Effect.forEach(server.current?.events ?? [], (queue) =>
        Queue.offer(queue, {
          type: "changed",
          projectId,
          artifactKey: created.key,
          reason: "created",
        }),
      );
      return created;
    }),
    /** Answers every `forkArtifacts.list` with an error until `failLists(id, false)`. */
    failLists: (environmentId: EnvironmentId, failing: boolean) =>
      Ref.set(
        servers.get(environmentId)!.listFailure,
        failing
          ? new ArtifactError({ code: "storage_error", message: "The library could not be read." })
          : null,
      ),
    /**
     * Holds every subscribe from here on before it listens, until the returned effect runs, as a
     * server slow to finish `PubSub.subscribe`.
     */
    holdSubscribes: Effect.fn("TestForkArtifacts.holdSubscribes")(function* (
      environmentId: EnvironmentId,
    ) {
      const server = servers.get(environmentId)!;
      const gate = yield* Deferred.make<void>();
      yield* Ref.set(server.subscribeGate, gate);
      return Ref.set(server.subscribeGate, null).pipe(
        Effect.andThen(Deferred.succeed(gate, undefined)),
        Effect.asVoid,
      );
    }),
    /**
     * Holds the next event the client takes from the environment's streams before it handles it,
     * as a busy client would, until `resume` runs. `paused` waits until one is held.
     */
    pauseDelivery: Effect.fn("TestForkArtifacts.pauseDelivery")(function* (
      environmentId: EnvironmentId,
    ) {
      const pause = { held: yield* Deferred.make<void>(), resume: yield* Deferred.make<void>() };
      deliveryPauses.set(environmentId, pause);
      return {
        paused: Deferred.await(pause.held),
        resume: Deferred.succeed(pause.resume, undefined).pipe(Effect.asVoid),
      };
    }),
    /** Fails the next `count` subscribes with a transport error before they listen. */
    failNextSubscribes: (environmentId: EnvironmentId, count: number) =>
      Ref.set(servers.get(environmentId)!.subscribeFailures, count),
    /** Ends each open event stream with a transport error while the session stays up. */
    failSubscriptions: (environmentId: EnvironmentId) =>
      Effect.forEach([...(servers.get(environmentId)!.current?.events ?? [])], (queue) =>
        Queue.fail(queue, transportLost()),
      ),
    /** Attaches a new session, as a first connect or a reconnect does. */
    connect: Effect.fn("TestForkArtifacts.connect")(function* (environmentId: EnvironmentId) {
      const server = servers.get(environmentId)!;
      const ref = sessionRefs.get(environmentId)!;
      server.current = yield* makeSession(server);
      yield* SubscriptionRef.set(ref, Option.some(server.current.session));
    }),
    /** Drops the environment's session, as a lost connection does. */
    disconnect: (environmentId: EnvironmentId) =>
      SubscriptionRef.set(sessionRefs.get(environmentId)!, Option.none()),
    /** Drops the environment's session and attaches a new one, as a reconnect does. */
    reconnect: Effect.fn("TestForkArtifacts.reconnect")(function* (environmentId: EnvironmentId) {
      const server = servers.get(environmentId)!;
      const ref = sessionRefs.get(environmentId)!;
      yield* SubscriptionRef.set(ref, Option.none());
      server.current = yield* makeSession(server);
      yield* SubscriptionRef.set(ref, Option.some(server.current.session));
    }),
  };
});
