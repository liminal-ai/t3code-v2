import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_SETTINGS_WS_METHODS,
  ForkSettingsError,
  type ForkSettingsPatch,
  type ThreadSettingsView,
} from "@t3tools/contracts/fork/forkSettings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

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
import type { EnvironmentThreadShell } from "../../state/shell.ts";
import {
  createForkSettingsEnvironmentAtoms,
  hasLimbaseHome,
  limbaseHomeOf,
  refusalOf,
} from "./forkSettings.ts";

const LIMBASE = ProviderInstanceId.make("claudeLimbase");
const PLAIN = ProviderInstanceId.make("claudeAgent");
const THREAD = ThreadId.make("thread");

type Shell = Pick<
  EnvironmentThreadShell,
  "providerInstanceId" | "modelSelection" | "activeProviderThreadId" | "latestRun"
> & { readonly title?: string };

const NO_THREADS: ReadonlySet<ThreadId> = new Set();

const shell = (overrides: Partial<Shell> = {}): Shell => ({
  title: "Thread",
  providerInstanceId: LIMBASE,
  modelSelection: { instanceId: LIMBASE, model: "a" },
  activeProviderThreadId: null,
  latestRun: null,
  ...overrides,
});

const run = (ended: boolean) =>
  ({
    runId: "run-1",
    completedAt: ended ? "2026-11-24T00:00:00.000Z" : null,
  }) as unknown as Shell["latestRun"];

const threadView = (model: string): ThreadSettingsView => ({
  limbaseCompaction: {
    value: {},
    instance: {},
    model,
    contextWindow: 1_000_000,
    hardLimit: 920_000,
    profile: "1m",
    defaults: {
      profiles: {
        haiku: { trigger: 85_000, target: 42_000 },
        standard: { trigger: 140_000, target: 70_000 },
        "1m": { trigger: 700_000, target: 120_000 },
      },
      coldReturnSize: 300_000,
    },
    applied: null,
  },
});

interface EnvironmentFixture {
  readonly id: EnvironmentId;
  readonly model: string;
  readonly scopes: ReadonlyArray<string>;
  readonly limbaseHome: string;
}

const makeHarness = Effect.fn("TestForkSettings.makeHarness")(function* (
  fixtures: ReadonlyArray<EnvironmentFixture>,
) {
  const calls: Array<{ environmentId: EnvironmentId; method: string; input: unknown }> = [];
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const sessionsByHost = new Map<string, ReadonlyArray<string>>();
  for (const fixture of fixtures) {
    const host = `${fixture.id}.example.test`;
    sessionsByHost.set(host, fixture.scopes);
    const target = new PrimaryConnectionTarget({
      environmentId: fixture.id,
      label: fixture.id,
      httpBaseUrl: `https://${host}`,
      wsBaseUrl: `wss://${host}`,
    });
    const record = (method: string, answer: (input: never) => unknown) => (input: never) =>
      Effect.sync(() => {
        calls.push({ environmentId: fixture.id, method, input });
        return answer(input);
      });
    const client = {
      [FORK_SETTINGS_WS_METHODS.getThread]: record(FORK_SETTINGS_WS_METHODS.getThread, () =>
        threadView(fixture.model),
      ),
      [FORK_SETTINGS_WS_METHODS.setThread]: record(FORK_SETTINGS_WS_METHODS.setThread, () =>
        threadView(fixture.model),
      ),
      [FORK_SETTINGS_WS_METHODS.setInstance]: record(
        FORK_SETTINGS_WS_METHODS.setInstance,
        () => ({}),
      ),
    };
    const prepared: PreparedConnection = {
      environmentId: fixture.id,
      label: fixture.id,
      httpBaseUrl: `https://${host}`,
      socketUrl: `wss://${host}/ws`,
      httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
      target,
    };
    supervisors.set(
      fixture.id,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(
          Option.some({ client, closed: Effect.never } as unknown as RpcSession),
        ),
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
      // Explicit grants, so operate does not imply providers:manage as a legacy session's does.
      permissions: scopes,
    }) as AuthSessionState;
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisorOf(environmentId),
    );
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisorOf(environmentId),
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

  const shells = Atom.family((_key: string) =>
    Atom.make<Shell | null>(shell()).pipe(Atom.keepAlive),
  );
  const pending = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(NO_THREADS).pipe(Atom.keepAlive),
  );
  const configs = Atom.family((environmentId: EnvironmentId) => {
    const fixture = fixtures.find(({ id }) => id === environmentId)!;
    const config = {
      settings: {
        providerInstances: {
          [LIMBASE]: { driver: "claudeAgent", config: { limbaseHome: fixture.limbaseHome } },
          [PLAIN]: { driver: "claudeAgent", config: {} },
        },
      },
    } as unknown as { readonly settings: Pick<ServerSettings, "providerInstances"> };
    return Atom.make(config);
  });
  const atoms = createForkSettingsEnvironmentAtoms(runtime, {
    threadShellAtom: (ref) => shells(`${ref.environmentId}:${ref.threadId}`),
    pendingThreadIdsAtom: pending,
    serverConfigValueAtom: configs,
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const threadQuery = (environmentId: EnvironmentId) =>
    atoms.thread({ environmentId, input: { threadId: THREAD } });
  const readThread = (environmentId: EnvironmentId) =>
    AtomRegistry.getResult(registry, threadQuery(environmentId), { suspendOnWaiting: true }).pipe(
      Effect.tap(() => Effect.yieldNow),
    );
  const threadReads = (environmentId: EnvironmentId) =>
    calls.filter(
      (call) =>
        call.environmentId === environmentId && call.method === FORK_SETTINGS_WS_METHODS.getThread,
    );
  return {
    atoms,
    calls,
    registry,
    threadQuery,
    readThread,
    threadReads,
    setShell: (environmentId: EnvironmentId, next: Shell) =>
      registry.set(shells(`${environmentId}:${THREAD}`), next),
    setPending: (environmentId: EnvironmentId, ids: ReadonlyArray<ThreadId>) =>
      registry.set(pending(environmentId), new Set(ids)),
  };
});

const HOME = EnvironmentId.make("home");
const AWAY = EnvironmentId.make("away");
const environments: ReadonlyArray<EnvironmentFixture> = [
  {
    id: HOME,
    model: "claude-opus-4-6",
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    limbaseHome: "~/limbase",
  },
  { id: AWAY, model: "claude-sonnet-4-6", scopes: [AuthOrchestrationReadScope], limbaseHome: "" },
];

describe("fork settings atoms", () => {
  it.effect("reads each environment's thread settings from that environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(environments);
      const home = yield* harness.readThread(HOME);
      const away = yield* harness.readThread(AWAY);
      expect(home.limbaseCompaction?.model).toBe("claude-opus-4-6");
      expect(away.limbaseCompaction?.model).toBe("claude-sonnet-4-6");
      expect(harness.threadReads(HOME)).toHaveLength(1);
      expect(harness.threadReads(AWAY)).toHaveLength(1);
    }),
  );

  it.effect(
    "reads again on a model pick, again once the server has it, and on a turn's end, but not on a rename",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(environments);
        const unmount = harness.registry.mount(harness.threadQuery(HOME));
        yield* Effect.addFinalizer(() => Effect.sync(unmount));
        yield* harness.readThread(HOME);
        expect(harness.threadReads(HOME).map(({ input }) => input)).toEqual([{ threadId: THREAD }]);

        harness.setShell(HOME, shell({ title: "Renamed" }));
        yield* harness.readThread(HOME);
        expect(harness.threadReads(HOME)).toHaveLength(1);

        const picked = shell({ modelSelection: { instanceId: LIMBASE, model: "b" } });
        Atom.batch(() => {
          harness.setPending(HOME, [THREAD]);
          harness.setShell(HOME, picked);
        });
        yield* harness.readThread(HOME);
        expect(harness.threadReads(HOME)).toHaveLength(2);
        harness.setPending(HOME, []);
        yield* harness.readThread(HOME);
        expect(harness.threadReads(HOME)).toHaveLength(3);

        harness.setShell(HOME, { ...picked, latestRun: run(false) });
        yield* harness.readThread(HOME);
        harness.setShell(HOME, { ...picked, latestRun: run(true) });
        yield* harness.readThread(HOME);
        expect(harness.threadReads(HOME)).toHaveLength(5);
        expect(harness.threadReads(AWAY)).toHaveLength(0);
      }),
  );

  it.effect(
    "asks again for the model the card shows, so the server reads Limbase only for a new one",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(environments);
        yield* harness.readThread(HOME);
        harness.registry.refresh(harness.threadQuery(HOME));
        yield* harness.readThread(HOME);
        expect(harness.threadReads(HOME).map(({ input }) => input)).toEqual([
          { threadId: THREAD },
          { threadId: THREAD, shownModel: "claude-opus-4-6" },
        ]);
      }),
  );

  it.effect("shows Limbase settings only on a thread whose instance has a Limbase home", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(environments);
      const onLimbase = (environmentId: EnvironmentId) =>
        harness.registry.get(harness.atoms.threadOnLimbase(environmentId, THREAD));
      expect(onLimbase(HOME)).toBe(true);
      expect(onLimbase(AWAY)).toBe(false);
      harness.setShell(HOME, shell({ providerInstanceId: PLAIN }));
      expect(onLimbase(HOME)).toBe(false);
      expect(harness.calls).toEqual([]);
    }),
  );

  it.effect(
    "refuses a write the connection's scopes do not allow before it reaches the server",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(environments);
        const settings: ForkSettingsPatch = {
          limbaseCompaction: { compactAt: { tokens: 650_000 } },
        };
        const refusedThread = yield* harness.atoms.setThread
          .run(harness.registry, { environmentId: AWAY, input: { threadId: THREAD, settings } })
          .pipe(Effect.flip);
        expect(refusedThread).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
        const refusedInstance = yield* harness.atoms.setInstance
          .run(harness.registry, { environmentId: HOME, input: { instanceId: LIMBASE, settings } })
          .pipe(Effect.flip);
        expect(refusedInstance).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(harness.calls).toEqual([]);

        yield* harness.atoms.setThread.run(harness.registry, {
          environmentId: HOME,
          input: { threadId: THREAD, settings },
        });
        expect(harness.calls).toEqual([
          {
            environmentId: HOME,
            method: FORK_SETTINGS_WS_METHODS.setThread,
            input: { threadId: THREAD, settings },
          },
        ]);
      }),
  );
});

describe("fork settings helpers", () => {
  it("reads an instance's Limbase home and whether a Claude instance has one", () => {
    expect(limbaseHomeOf({ limbaseHome: " ~/limbase " })).toBe("~/limbase");
    expect(limbaseHomeOf({})).toBe("");
    expect(limbaseHomeOf(null)).toBe("");
    const settings = {
      providerInstances: {
        [LIMBASE]: { driver: "claudeAgent", config: { limbaseHome: "~/limbase" } },
        codex: { driver: "codex", config: { limbaseHome: "~/limbase" } },
      },
    } as never;
    expect(hasLimbaseHome(settings, LIMBASE)).toBe(true);
    expect(hasLimbaseHome(settings, ProviderInstanceId.make("codex"))).toBe(false);
    expect(hasLimbaseHome(settings, null)).toBe(false);
    expect(hasLimbaseHome(undefined, LIMBASE)).toBe(false);
  });

  it("names a refused save's reason and nothing for a success or an interruption", () => {
    expect(
      refusalOf(AsyncResult.failure(Cause.fail(new ForkSettingsError({ message: "Refused." })))),
    ).toBe("Refused.");
    expect(refusalOf(AsyncResult.success({}))).toBeNull();
    expect(refusalOf(AsyncResult.failure(Cause.interrupt()))).toBeNull();
  });
});
