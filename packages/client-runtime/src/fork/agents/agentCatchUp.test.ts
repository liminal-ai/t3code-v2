import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type AgentCatchUp,
  type AgentCatchUpEvent,
  FORK_AGENT_CATCH_UP_WS_METHODS,
} from "@t3tools/contracts/fork/agentCatchUp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as RpcHttp from "../../rpc/http.ts";
import type { RpcSession } from "../../rpc/session.ts";
import {
  applyAgentCatchUpEvent,
  citedSources,
  createAgentCatchUpEnvironmentAtoms,
} from "./agentCatchUp.ts";

const HOME = EnvironmentId.make("home");
const ORDERS = ThreadId.make("orders");
const DOCS = ThreadId.make("docs");

const catchUp = (
  threadId: ThreadId,
  status: AgentCatchUp["status"],
  overrides: Partial<AgentCatchUp> = {},
): AgentCatchUp => ({
  threadId,
  status,
  brief: null,
  sources: [],
  generatedAt: null,
  throughMessageId: null,
  throughAt: null,
  throughRunOrdinal: null,
  lastHumanMessageId: null,
  lastHumanAt: "2026-05-12T08:10:00.000Z",
  model: null,
  error: null,
  ...overrides,
});

describe("applyAgentCatchUpEvent", () => {
  it("follows each thread, and starts over with every snapshot", () => {
    const events: AgentCatchUpEvent[] = [
      { type: "snapshot", catchUps: [catchUp(ORDERS, "ready"), catchUp(DOCS, "ready")] },
      { type: "updated", catchUp: catchUp(ORDERS, "generating") },
      { type: "removed", threadId: DOCS },
    ];
    const held = events.reduce(applyAgentCatchUpEvent, new Map<ThreadId, AgentCatchUp>());
    expect([...held.values()].map(({ threadId, status }) => [threadId, status])).toEqual([
      [ORDERS, "generating"],
    ]);
    // A reconnect missed that the thread's catch-up was dropped.
    expect(applyAgentCatchUpEvent(held, { type: "snapshot", catchUps: [] }).size).toBe(0);
  });
});

it("lists an entry's sources in the order it cites them, without unknown ones", () => {
  const source = (id: string) => ({
    messageId: MessageId.make(id),
    role: "assistant" as const,
    sentAt: "2026-05-12T08:10:00.000Z",
    quote: null,
  });
  const cited = citedSources(
    { sources: [source("a"), source("b")] },
    ["b", "gone", "a"].map((id) => MessageId.make(id)),
  );
  expect(cited.map(({ messageId }) => messageId)).toEqual(["b", "a"]);
});

const makeHarness = Effect.fn("TestAgentCatchUp.makeHarness")(function* (capable: boolean) {
  const events = yield* Queue.unbounded<AgentCatchUpEvent>();
  const calls: string[] = [];
  const client = {
    [FORK_AGENT_CATCH_UP_WS_METHODS.subscribe]: () => {
      calls.push(FORK_AGENT_CATCH_UP_WS_METHODS.subscribe);
      return Stream.fromQueue(events);
    },
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: HOME,
      label: HOME,
      httpBaseUrl: "https://home.example.test",
      wsBaseUrl: "wss://home.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(
      Option.some({ client, closed: Effect.never } as unknown as RpcSession),
    ),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async () => Response.json({})),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const config = Atom.make({
    environment: { capabilities: capable ? { forkAgentCatchUp: true } : {} },
  });
  const atoms = createAgentCatchUpEnvironmentAtoms(runtime, registry, {
    serverConfigValueAtom: () => config,
  });
  const orders = atoms.catchUp(HOME, ORDERS);
  yield* Effect.acquireRelease(
    Effect.sync(() => registry.mount(atoms.events(HOME))),
    (unmount) => Effect.sync(unmount),
  );
  /** Waits for the thread's catch-up to have `status`, or for there to be none. */
  const until = (status: AgentCatchUp["status"] | null) =>
    AtomRegistry.toStream(registry, orders).pipe(
      Stream.filter((held) => (held?.status ?? null) === status),
      Stream.runHead,
    );
  return { atoms, calls, events, registry, orders, until };
});

describe("agent catch-up environment atoms", () => {
  it.effect("keeps every thread's catch-up from one subscription, until the app forgets it", () =>
    Effect.gen(function* () {
      const { atoms, calls, events, orders, registry, until } = yield* makeHarness(true);
      expect(registry.get(atoms.supported(HOME))).toBe(true);
      yield* Queue.offer(events, {
        type: "snapshot",
        catchUps: [catchUp(ORDERS, "ready"), catchUp(DOCS, "unavailable")],
      });
      yield* until("ready");
      expect(registry.get(atoms.catchUp(HOME, DOCS))?.status).toBe("unavailable");
      yield* Queue.offer(events, { type: "updated", catchUp: catchUp(ORDERS, "generating") });
      yield* until("generating");
      yield* Queue.offer(events, { type: "removed", threadId: ORDERS });
      yield* until(null);
      expect(calls).toHaveLength(1);

      atoms.clearEnvironment(HOME);
      expect(registry.get(atoms.catchUp(HOME, DOCS))).toBeNull();
      expect(registry.get(orders)).toBeNull();
    }),
  );

  it.effect("never calls a server that does not know the method", () =>
    Effect.gen(function* () {
      const { atoms, calls, orders, registry } = yield* makeHarness(false);
      yield* Effect.yieldNow;
      expect(registry.get(atoms.supported(HOME))).toBe(false);
      expect(registry.get(orders)).toBeNull();
      expect(calls).toEqual([]);
    }),
  );
});
