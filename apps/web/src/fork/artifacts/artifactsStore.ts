import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ArtifactEvent,
  ArtifactPresentEvent,
  ArtifactReadResult,
} from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { create } from "zustand";

import { readProject, readThreadShell } from "~/state/entities";
import {
  liveArtifactsClient,
  toArtifactRequestError,
  type ArtifactsClient,
} from "./artifactsClient";
import { servesFromGrant } from "./model";

const liveClients = new Map<EnvironmentId, ArtifactsClient>();
let clientFactory = (environmentId: EnvironmentId): ArtifactsClient => {
  let client = liveClients.get(environmentId);
  if (client === undefined) {
    client = liveArtifactsClient(environmentId);
    liveClients.set(environmentId, client);
  }
  return client;
};

export function artifactsClient(environmentId: EnvironmentId): ArtifactsClient {
  return clientFactory(environmentId);
}

/** Routes every environment's requests to `factory` until disposed, for tests. */
export function provideArtifactsClient(
  factory: (environmentId: EnvironmentId) => ArtifactsClient,
): Disposable {
  const previous = clientFactory;
  clientFactory = factory;
  return {
    [Symbol.dispose]: () => {
      clientFactory = previous;
    },
  };
}

export interface ArtifactsTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  /** The thread the library opened over, which closing returns to. */
  readonly threadId: ThreadId | null;
  readonly threadTitle: string | null;
  /** Opens on this artifact instead of the one the project last showed. */
  readonly artifactKey: string | null;
  /** The agent that put the artifact on screen, when one did rather than the user. */
  readonly presentedBy: string | null;
}

interface ArtifactsState {
  readonly open: boolean;
  /** Changes on every open, so the workspace starts fresh. */
  readonly session: number;
  readonly target: ArtifactsTarget | null;
  /** The thread the user is looking at in the main window, if any. */
  readonly foregroundThread: ScopedThreadRef | null;
  /** The artifact last shown in each project, so reopening returns to it. */
  readonly selection: Readonly<Record<string, string>>;
}

export const useArtifactsStore = create<ArtifactsState>(() => ({
  open: false,
  session: 0,
  target: null,
  foregroundThread: null,
  selection: {},
}));

export function resetArtifactsStore(): void {
  useArtifactsStore.setState({
    open: false,
    target: null,
    foregroundThread: null,
    selection: {},
  });
}

export const projectScope = (environmentId: EnvironmentId, projectId: ProjectId): string =>
  JSON.stringify([environmentId, projectId]);

export function openArtifacts(target: ArtifactsTarget): void {
  useArtifactsStore.setState((state) => ({
    open: true,
    session: state.session + 1,
    target,
  }));
}

export function closeArtifacts(): void {
  useArtifactsStore.setState({ open: false });
}

export function setForegroundThread(thread: ScopedThreadRef | null): void {
  const current = useArtifactsStore.getState().foregroundThread;
  if (current?.environmentId === thread?.environmentId && current?.threadId === thread?.threadId) {
    return;
  }
  useArtifactsStore.setState({ foregroundThread: thread });
}

export function rememberSelection(scope: string, key: string): void {
  useArtifactsStore.setState((state) => ({ selection: { ...state.selection, [scope]: key } }));
}

/**
 * Whether an agent's `artifact_show` may open the library now: only over the thread on screen,
 * while the page is visible, and never over a library that is already open.
 */
export function canPresent(
  state: Pick<ArtifactsState, "open" | "foregroundThread">,
  environmentId: EnvironmentId,
  event: Pick<ArtifactPresentEvent, "threadId">,
  visible: boolean,
): boolean {
  const thread = state.foregroundThread;
  return (
    visible &&
    !state.open &&
    thread !== null &&
    thread.environmentId === environmentId &&
    thread.threadId === event.threadId
  );
}

const pageVisible = () => typeof document === "undefined" || document.visibilityState === "visible";

/**
 * Opens what an agent presents when {@link canPresent} allows; otherwise drops it. Nothing waits
 * for the user to come back, so the link in chat is how they find it later.
 */
export function presentArtifact(
  environmentId: EnvironmentId,
  event: ArtifactPresentEvent,
): boolean {
  if (!canPresent(useArtifactsStore.getState(), environmentId, event, pageVisible())) return false;
  openArtifacts({
    environmentId,
    projectId: event.projectId,
    projectName: readProject(scopeProjectRef(environmentId, event.projectId))?.title ?? "Project",
    threadId: event.threadId,
    threadTitle: readThreadShell(scopeThreadRef(environmentId, event.threadId))?.title ?? null,
    artifactKey: event.artifactKey,
    presentedBy: event.presentedBy.label,
  });
  return true;
}

/** Bumped on every change to a project's library; every read of the project depends on it. */
const generationAtom = Atom.family((_scope: string) => Atom.make(0).pipe(Atom.keepAlive));

export function refreshProjectArtifacts(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  projectId: ProjectId,
): void {
  registry.update(generationAtom(projectScope(environmentId, projectId)), (count) => count + 1);
}

export function handleArtifactEvent(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  event: ArtifactEvent,
): void {
  if (event.type === "changed") {
    refreshProjectArtifacts(registry, environmentId, event.projectId);
    return;
  }
  presentArtifact(environmentId, event);
}

const parseScope = (scope: string) => {
  const [environmentId, projectId, ...rest] = JSON.parse(scope) as [
    EnvironmentId,
    ProjectId,
    ...(string | null)[],
  ];
  return { environmentId, projectId, rest, scope: projectScope(environmentId, projectId) };
};

const request = <A>(load: () => Promise<A>) =>
  Effect.tryPromise({ try: load, catch: toArtifactRequestError });

const IDLE_TTL_MS = 5 * 60_000;

const libraryFamily = Atom.family((scope: string) =>
  Atom.make((get) => {
    const { environmentId, projectId } = parseScope(scope);
    get(generationAtom(scope));
    return request(() => artifactsClient(environmentId).list(projectId));
  }).pipe(Atom.setIdleTTL(IDLE_TTL_MS)),
);

export const libraryAtom = (environmentId: EnvironmentId, projectId: ProjectId) =>
  libraryFamily(projectScope(environmentId, projectId));

export interface ArtifactView {
  readonly read: ArtifactReadResult;
  readonly frameUrl: string | null;
}

const viewFamily = Atom.family((key: string) =>
  Atom.make((get) => {
    const { environmentId, projectId, rest, scope } = parseScope(key);
    const [artifactKey, revision] = rest as [string, string | null];
    get(generationAtom(scope));
    const client = artifactsClient(environmentId);
    const at = revision === null ? {} : { revision };
    return request(async (): Promise<ArtifactView> => {
      const head = await client.get({ projectId, key: artifactKey, ...at, includeContent: false });
      const kind = head.artifact.kind;
      const withContent =
        kind !== "site" && kind !== "image" && kind !== "pdf" && kind !== "binary";
      const [read, frameUrl] = await Promise.all([
        withContent ? client.get({ projectId, key: artifactKey, ...at }) : head,
        servesFromGrant(kind)
          ? client.deliveryUrl({ projectId, key: artifactKey, ...at })
          : Promise.resolve(null),
      ]);
      return { read, frameUrl };
    });
  }).pipe(Atom.setIdleTTL(60_000)),
);

export const artifactViewAtom = (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  key: string,
  revision: string | null,
) => viewFamily(JSON.stringify([environmentId, projectId, key, revision]));

const historyFamily = Atom.family((key: string) =>
  Atom.make((get) => {
    const { environmentId, projectId, rest, scope } = parseScope(key);
    get(generationAtom(scope));
    return request(() =>
      artifactsClient(environmentId).history({ projectId, key: rest[0]!, limit: 100 }),
    );
  }).pipe(Atom.setIdleTTL(60_000)),
);

export const artifactHistoryAtom = (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  key: string,
) => historyFamily(JSON.stringify([environmentId, projectId, key]));

const remoteFamily = Atom.family((scope: string) =>
  Atom.make((get) => {
    const { environmentId, projectId } = parseScope(scope);
    get(generationAtom(scope));
    return request(() => artifactsClient(environmentId).getRemote(projectId));
  }).pipe(Atom.setIdleTTL(60_000)),
);

export const artifactRemoteAtom = (environmentId: EnvironmentId, projectId: ProjectId) =>
  remoteFamily(projectScope(environmentId, projectId));
