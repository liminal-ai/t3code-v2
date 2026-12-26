import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_ARTIFACTS_WS_METHODS,
  type ArtifactEvent,
  type ArtifactPresentEvent,
  type ArtifactReadResult,
} from "@t3tools/contracts/fork/artifacts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";

import type { PreparedConnection } from "../../connection/model.ts";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { subscribeDynamicWithInput } from "../../rpc/client.ts";
import type { RpcSession } from "../../rpc/session.ts";
import { followStreamInEnvironment } from "../../state/runtime.ts";
import { createForkArtifactsClientFactory, type ForkArtifactsClient } from "./client.ts";
import { toArtifactRequestError } from "./helpers.ts";
import { servesFromGrant } from "./model.ts";

export interface ForkArtifactsEnvironmentDeps {
  /** The environment's prepared connection, or `null` while it has none. */
  readonly getConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly fetch: typeof globalThis.fetch;
  /** An agent's `artifact_show`. The client decides whether to open it, as only it knows what is on screen. */
  readonly onPresent: (environmentId: EnvironmentId, event: ArtifactPresentEvent) => void;
}

export interface ArtifactView {
  readonly read: ArtifactReadResult;
  readonly frameUrl: string | null;
}

const LIBRARY_IDLE_TTL_MS = 5 * 60_000;
const READ_IDLE_TTL_MS = 60_000;

const request = <A>(load: () => Promise<A>) =>
  Effect.tryPromise({ try: load, catch: toArtifactRequestError });

/** The session's server sends `ready` on `forkArtifacts.subscribe`, read from its loaded config. */
const supportsSubscribeReady = (session: RpcSession) =>
  session.initialConfig === undefined
    ? Effect.succeed(false)
    : session.initialConfig.pipe(
        Effect.map(
          (config) => config.environment.capabilities.forkArtifactsSubscribeReady === true,
        ),
        Effect.orElseSucceed(() => false),
      );

const parseKey = (key: string) =>
  JSON.parse(key) as [EnvironmentId, ProjectId, ...(string | null)[]];

/**
 * Project Artifacts on each environment: its client, every read of a project's library, and the
 * `forkArtifacts.subscribe` stream that keeps them fresh. Each read depends on its project's
 * generation, which a `changed` event, a subscribe attempt and a local write bump.
 */
export function createForkArtifactsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
  deps: ForkArtifactsEnvironmentDeps,
) {
  const liveClient = createForkArtifactsClientFactory({
    runtime,
    registry,
    getConnection: deps.getConnection,
    fetch: deps.fetch,
  });
  const clients = new Map<EnvironmentId, ForkArtifactsClient>();
  const cachedClient = (environmentId: EnvironmentId) => {
    let client = clients.get(environmentId);
    if (client === undefined) {
      client = liveClient(environmentId);
      clients.set(environmentId, client);
    }
    return client;
  };
  let clientFactory = cachedClient;
  const client = (environmentId: EnvironmentId) => clientFactory(environmentId);

  // Each project read so far, so a reconnect or a removal reaches every one of them.
  const generations = new Map<EnvironmentId, Map<ProjectId, Atom.Writable<number>>>();
  const generation = (environmentId: EnvironmentId, projectId: ProjectId) => {
    let projects = generations.get(environmentId);
    if (projects === undefined) {
      projects = new Map();
      generations.set(environmentId, projects);
    }
    let atom = projects.get(projectId);
    if (atom === undefined) {
      atom = Atom.make(0).pipe(Atom.keepAlive);
      projects.set(projectId, atom);
    }
    return atom;
  };
  const bump = (target: AtomRegistry.AtomRegistry, atom: Atom.Writable<number>) =>
    target.update(atom, (count) => count + 1);

  // While a subscribe that asked for `ready` waits for it, a new read waits too, so a cold load
  // reads each project once, after the server listens, instead of before and again on `ready`.
  const pendingReady = new Map<EnvironmentId, Deferred.Deferred<void>>();
  const releaseReadyGate = (environmentId: EnvironmentId, gate?: Deferred.Deferred<void>) => {
    const current = pendingReady.get(environmentId);
    if (current === undefined || (gate !== undefined && gate !== current)) return;
    pendingReady.delete(environmentId);
    Deferred.doneUnsafe(current, Effect.void);
  };
  const openReadyGate = (environmentId: EnvironmentId) => {
    releaseReadyGate(environmentId);
    const gate = Deferred.makeUnsafe<void>();
    pendingReady.set(environmentId, gate);
    return gate;
  };
  const awaitReady = (environmentId: EnvironmentId) =>
    Effect.suspend(() => {
      const gate = pendingReady.get(environmentId);
      return gate === undefined ? Effect.void : Deferred.await(gate);
    });

  // Projects with a read sent so far: only these can have missed a change, so only these read
  // again on `ready`.
  const readProjects = new Map<EnvironmentId, Set<ProjectId>>();
  const markRead = (environmentId: EnvironmentId, projectId: ProjectId) => {
    let projects = readProjects.get(environmentId);
    if (projects === undefined) {
      projects = new Set();
      readProjects.set(environmentId, projects);
    }
    projects.add(projectId);
  };
  const refreshEnvironment = (target: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    for (const projectId of readProjects.get(environmentId) ?? []) {
      bump(target, generation(environmentId, projectId));
    }
  };
  const refreshProject = (
    target: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => bump(target, generation(environmentId, projectId));

  const projectRequest = <A>(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    load: () => Promise<A>,
  ) =>
    awaitReady(environmentId).pipe(
      Effect.andThen(Effect.sync(() => markRead(environmentId, projectId))),
      Effect.andThen(request(load)),
    );

  const libraryFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, projectId] = parseKey(key);
      get(generation(environmentId, projectId));
      return projectRequest(environmentId, projectId, () => client(environmentId).list(projectId));
    }).pipe(Atom.setIdleTTL(LIBRARY_IDLE_TTL_MS)),
  );

  const archivedLibraryFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, projectId] = parseKey(key);
      get(generation(environmentId, projectId));
      return projectRequest(environmentId, projectId, () =>
        client(environmentId).list(projectId, { status: "archived" }),
      );
    }).pipe(Atom.setIdleTTL(LIBRARY_IDLE_TTL_MS)),
  );

  const viewFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, projectId, artifactKey, revision] = parseKey(key) as [
        EnvironmentId,
        ProjectId,
        string,
        string | null,
      ];
      get(generation(environmentId, projectId));
      const artifacts = client(environmentId);
      const at = revision === null ? {} : { revision };
      return projectRequest(environmentId, projectId, async (): Promise<ArtifactView> => {
        const head = await artifacts.get({
          projectId,
          key: artifactKey,
          ...at,
          includeContent: false,
        });
        const kind = head.artifact.kind;
        const withContent =
          kind !== "site" && kind !== "image" && kind !== "pdf" && kind !== "binary";
        const [read, frameUrl] = await Promise.all([
          withContent ? artifacts.get({ projectId, key: artifactKey, ...at }) : head,
          servesFromGrant(kind)
            ? artifacts.deliveryUrl({ projectId, key: artifactKey, ...at })
            : Promise.resolve(null),
        ]);
        return { read, frameUrl };
      });
    }).pipe(Atom.setIdleTTL(READ_IDLE_TTL_MS)),
  );

  const historyFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, projectId, artifactKey] = parseKey(key) as [
        EnvironmentId,
        ProjectId,
        string,
      ];
      get(generation(environmentId, projectId));
      return projectRequest(environmentId, projectId, () =>
        client(environmentId).history({ projectId, key: artifactKey, limit: 100 }),
      );
    }).pipe(Atom.setIdleTTL(READ_IDLE_TTL_MS)),
  );

  const remoteFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, projectId] = parseKey(key);
      get(generation(environmentId, projectId));
      return projectRequest(environmentId, projectId, () =>
        client(environmentId).getRemote(projectId),
      );
    }).pipe(Atom.setIdleTTL(READ_IDLE_TTL_MS)),
  );

  const handleEvent = (
    target: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    event: ArtifactEvent,
  ) => {
    if (event.type === "ready") {
      refreshEnvironment(target, environmentId);
      return;
    }
    if (event.type === "changed") {
      refreshProject(target, environmentId, event.projectId);
      return;
    }
    deps.onPresent(environmentId, event);
  };

  // Every subscribe attempt, on a first, the same or a new session, can follow missed `changed`
  // events, so each reads again every library read so far. A server that sends `ready` once it
  // listens gets that read on `ready`; an older one gets it as the attempt starts.
  const eventsFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) => {
        // The open attempt's gate, and its input, which tells its `ready` from a stale one.
        let activeGate: Deferred.Deferred<void> | undefined;
        let activeInput: object | undefined;
        const release = () => {
          if (activeGate !== undefined) releaseReadyGate(environmentId, activeGate);
          activeGate = undefined;
          activeInput = undefined;
        };
        return followStreamInEnvironment(
          environmentId,
          subscribeDynamicWithInput(
            FORK_ARTIFACTS_WS_METHODS.subscribe,
            (session) =>
              supportsSubscribeReady(session).pipe(
                Effect.map((ready) => {
                  if (ready) {
                    const input = { includeReady: true };
                    activeGate = openReadyGate(environmentId);
                    activeInput = input;
                    return input;
                  }
                  release();
                  refreshEnvironment(get.registry, environmentId);
                  return {};
                }),
              ),
            { onAttemptEnd: () => Effect.sync(release) },
          ),
        ).pipe(
          Stream.tap(([input, event]) =>
            Effect.sync(() => {
              // A `ready` still buffered from an attempt that has ended says nothing of this one.
              if (event.type === "ready" && input !== activeInput) return;
              handleEvent(get.registry, environmentId, event);
              // After the refresh: a released read can resume at once and count as read before
              // `ready`, which would read it twice.
              if (event.type === "ready") release();
            }),
          ),
          Stream.ensuring(Effect.sync(release)),
        );
      })
      .pipe(Atom.withLabel(`fork-artifacts:events:${environmentId}`)),
  );

  return {
    clientFor: client,
    /** Routes every environment's requests to `factory` until disposed, for tests. */
    provideClient: (factory: (environmentId: EnvironmentId) => ForkArtifactsClient): Disposable => {
      const previous = clientFactory;
      clientFactory = factory;
      return {
        [Symbol.dispose]: () => {
          clientFactory = previous;
        },
      };
    },
    library: (environmentId: EnvironmentId, projectId: ProjectId) =>
      libraryFamily(JSON.stringify([environmentId, projectId])),
    archivedLibrary: (environmentId: EnvironmentId, projectId: ProjectId) =>
      archivedLibraryFamily(JSON.stringify([environmentId, projectId])),
    view: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      key: string,
      revision: string | null,
    ) => viewFamily(JSON.stringify([environmentId, projectId, key, revision])),
    history: (environmentId: EnvironmentId, projectId: ProjectId, key: string) =>
      historyFamily(JSON.stringify([environmentId, projectId, key])),
    remote: (environmentId: EnvironmentId, projectId: ProjectId) =>
      remoteFamily(JSON.stringify([environmentId, projectId])),
    /** Reads every view of the project again, after a write or an edit made outside T3. */
    refreshProject,
    handleEvent,
    /** The environment's artifact events; mount it once per connected environment. */
    events: eventsFamily,
    /** Drops what an environment cached, once the app forgets it. */
    clearEnvironment: (environmentId: EnvironmentId) => {
      releaseReadyGate(environmentId);
      clients.delete(environmentId);
      // Bumping the kept generations, not dropping them, reloads each read still in the registry
      // with a fresh client and leaves mounted reads wired to later refreshes and events.
      for (const atom of generations.get(environmentId)?.values() ?? []) bump(registry, atom);
    },
  };
}
