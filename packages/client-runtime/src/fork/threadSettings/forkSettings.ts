import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  FORK_SETTINGS_RPC_SCOPES,
  FORK_SETTINGS_WS_METHODS,
} from "@t3tools/contracts/fork/forkSettings";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { scopeThreadRef } from "../../environment/scoped.ts";
import { request } from "../../rpc/client.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "../../state/runtime.ts";
import type { EnvironmentThreadShell } from "../../state/shell.ts";

type ThreadSettingsShell = Pick<
  EnvironmentThreadShell,
  "providerInstanceId" | "modelSelection" | "activeProviderThreadId" | "latestRun"
>;

/** The app's own atoms this state reads, so each client supplies the ones it already has. */
export interface ForkSettingsSources {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<ThreadSettingsShell | null>;
  /** Threads with an optimistic change the server has not confirmed yet. */
  readonly pendingThreadIdsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<{ readonly settings: Pick<ServerSettings, "providerInstances"> } | null>;
}

export type RefreshOutcome = "fresh" | "stale";

/** The scope each write needs, as the server enforces it. */
export const THREAD_SETTINGS_WRITE_SCOPE =
  FORK_SETTINGS_RPC_SCOPES[FORK_SETTINGS_WS_METHODS.setThread];
export const INSTANCE_SETTINGS_WRITE_SCOPE =
  FORK_SETTINGS_RPC_SCOPES[FORK_SETTINGS_WS_METHODS.setInstance];

// A picked model changes the shell before the server has it, so the card reads again once the
// pending flag clears, and a rename or other shell change does not refresh it at all.
const threadSettingsSignal = (shell: ThreadSettingsShell | null, awaitingServer: boolean) => {
  if (shell === null) return null;
  const run = shell.latestRun;
  return JSON.stringify([
    awaitingServer,
    shell.providerInstanceId,
    shell.modelSelection,
    shell.activeProviderThreadId,
    run?.runId ?? null,
    run !== null && (run.turnEnded === true || run.completedAt !== null),
  ]);
};

export const limbaseHomeOf = (config: unknown) =>
  typeof config === "object" && config !== null && "limbaseHome" in config
    ? String(config.limbaseHome).trim()
    : "";

export const hasLimbaseHome = (
  settings: Pick<ServerSettings, "providerInstances"> | undefined,
  instanceId: ProviderInstanceId | null,
) => {
  const entry = instanceId === null ? undefined : settings?.providerInstances[instanceId];
  return entry?.driver === "claudeAgent" && limbaseHomeOf(entry.config) !== "";
};

export const refusalOf = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error ? failure.message : String(failure);
};

async function waitForAtomValue<A>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atom: Atom.Atom<A>;
  readonly predicate: (value: A) => boolean;
  readonly timeoutMs: number;
}): Promise<boolean> {
  if (input.predicate(input.registry.get(input.atom))) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
      unsubscribe?.();
      resolve(result);
    };
    unsubscribe = input.registry.subscribe(input.atom, (value) => {
      if (input.predicate(value)) finish(true);
    });
    if (settled) {
      unsubscribe();
      return;
    }
    // Close the gap between the first read and the subscription.
    if (input.predicate(input.registry.get(input.atom))) {
      finish(true);
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-timers -- a Promise API for React and mobile callers, outside an Effect runtime
    timeoutId = globalThis.setTimeout(() => finish(false), input.timeoutMs);
  });
}

/** Refreshes a query and waits for its next settled answer: `stale` on a failure or a timeout. */
export async function refreshAndWait(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly timeoutMs: number;
}): Promise<RefreshOutcome> {
  const { registry, atom } = input;
  const before = registry.get(atom);
  registry.refresh(atom);
  const settled = await waitForAtomValue({
    registry,
    atom,
    predicate: (result) => result !== before && !result.waiting,
    timeoutMs: input.timeoutMs,
  });
  return settled && AsyncResult.isSuccess(registry.get(atom)) ? "fresh" : "stale";
}

/**
 * The fork's thread and instance settings on each environment. A thread's settings read again
 * when its instance, model, provider thread or latest turn changes, and keep asking for the model
 * the card shows, so the server reads Limbase only for a model it has not shown yet.
 */
export function createForkSettingsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  sources: ForkSettingsSources,
) {
  const thread = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:fork-settings:thread",
    tag: FORK_SETTINGS_WS_METHODS.getThread,
    staleTimeMs: 15_000,
    idleTtlMs: 60_000,
    refreshTrigger: ({ environmentId, input }) => {
      const shell = sources.threadShellAtom(scopeThreadRef(environmentId, input.threadId));
      const pending = sources.pendingThreadIdsAtom(environmentId);
      return Atom.make((get) => threadSettingsSignal(get(shell), get(pending).has(input.threadId)));
    },
    execute: (input, _emit, previous) => {
      const shownModel = Option.getOrUndefined(previous)?.limbaseCompaction?.model;
      return request(
        FORK_SETTINGS_WS_METHODS.getThread,
        typeof shownModel === "string" ? { ...input, shownModel } : input,
      );
    },
  });
  const setThread = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:fork-settings:set-thread",
    tag: FORK_SETTINGS_WS_METHODS.setThread,
  });
  const instance = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:fork-settings:instance",
    tag: FORK_SETTINGS_WS_METHODS.getInstance,
    staleTimeMs: 15_000,
    idleTtlMs: 60_000,
  });
  const setInstance = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:fork-settings:set-instance",
    tag: FORK_SETTINGS_WS_METHODS.setInstance,
  });
  const threadOnLimbaseFamily = Atom.family((environmentId: EnvironmentId) => {
    const config = sources.serverConfigValueAtom(environmentId);
    return Atom.family((threadId: ThreadId) => {
      const shell = sources.threadShellAtom(scopeThreadRef(environmentId, threadId));
      return Atom.make((get) =>
        hasLimbaseHome(get(config)?.settings, get(shell)?.providerInstanceId ?? null),
      );
    });
  });
  return {
    thread,
    setThread,
    instance,
    setInstance,
    /** Whether the thread's instance has a Limbase home, so its compaction settings apply. */
    threadOnLimbase: (environmentId: EnvironmentId, threadId: ThreadId) =>
      threadOnLimbaseFamily(environmentId)(threadId),
  };
}
