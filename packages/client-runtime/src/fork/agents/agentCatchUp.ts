import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  type AgentCatchUp,
  type AgentCatchUpEvent,
  type AgentCatchUpSource,
  FORK_AGENT_CATCH_UP_WS_METHODS,
} from "@t3tools/contracts/fork/agentCatchUp";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { subscribe } from "../../rpc/client.ts";
import { createEnvironmentRpcCommand, followStreamInEnvironment } from "../../state/runtime.ts";

type CatchUps = ReadonlyMap<ThreadId, AgentCatchUp>;
const NONE: CatchUps = new Map();

/** What the client holds after `event`. A snapshot starts over, as each new subscription does. */
export function applyAgentCatchUpEvent(held: CatchUps, event: AgentCatchUpEvent): CatchUps {
  if (event.type === "snapshot") {
    return new Map(event.catchUps.map((catchUp) => [catchUp.threadId, catchUp]));
  }
  const next = new Map(held);
  if (event.type === "updated") next.set(event.catchUp.threadId, event.catchUp);
  else next.delete(event.threadId);
  return next;
}

/** The messages an entry cites, in its order. A link to one needs its source. */
export const citedSources = (
  catchUp: Pick<AgentCatchUp, "sources">,
  messageIds: ReadonlyArray<MessageId>,
): AgentCatchUpSource[] =>
  messageIds.flatMap((id) => catchUp.sources.find(({ messageId }) => messageId === id) ?? []);

/** The app's own atom this state reads, so each client supplies the one it already has. */
export interface AgentCatchUpAtomSources {
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<{
    readonly environment: {
      readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "forkAgentCatchUp">;
    };
  } | null>;
}

/**
 * The agents' catch-ups on each environment. While `events` is mounted, one subscription keeps
 * them all, so a row can show its own without asking the server for anything.
 */
export function createAgentCatchUpEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
  sources: AgentCatchUpAtomSources,
) {
  const held = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(NONE).pipe(
      Atom.keepAlive,
      Atom.withLabel(`fork-agent-catch-up:held:${environmentId}`),
    ),
  );
  /** An older server has no such method, and must not be called. */
  const supported = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(sources.serverConfigValueAtom(environmentId))?.environment.capabilities
          .forkAgentCatchUp === true,
    ),
  );
  const clear = { type: "snapshot", catchUps: [] } as const satisfies AgentCatchUpEvent;
  const events = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) =>
        get(supported(environmentId))
          ? followStreamInEnvironment(
              environmentId,
              subscribe(FORK_AGENT_CATCH_UP_WS_METHODS.subscribe, {}),
              { onRemoved: Stream.succeed(clear) },
            ).pipe(
              Stream.tap((event) =>
                Effect.sync(() =>
                  get.registry.update(held(environmentId), (current) =>
                    applyAgentCatchUpEvent(current, event),
                  ),
                ),
              ),
            )
          : Stream.never,
      )
      .pipe(Atom.withLabel(`fork-agent-catch-up:events:${environmentId}`)),
  );
  const catchUps = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((threadId: ThreadId) =>
      Atom.make((get) => get(held(environmentId)).get(threadId) ?? null),
    ),
  );
  return {
    supported,
    /** Keeps the environment's catch-ups current while mounted. */
    events,
    catchUp: (environmentId: EnvironmentId, threadId: ThreadId) =>
      catchUps(environmentId)(threadId),
    refresh: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-agent-catch-up:refresh",
      tag: FORK_AGENT_CATCH_UP_WS_METHODS.refresh,
    }),
    /** Drops what an environment sent, once the app forgets it. */
    clearEnvironment: (environmentId: EnvironmentId) => registry.set(held(environmentId), NONE),
  };
}
