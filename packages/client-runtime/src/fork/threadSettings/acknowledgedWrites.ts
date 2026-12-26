import type { AtomCommandResult } from "../../state/runtime.ts";
import { type RefreshOutcome, refusalOf } from "./forkSettings.ts";

export type WriteStatus = "saving" | "retrying" | null;

/** One owner of settings, such as a thread or an instance, keyed as `${environmentId}:${id}`. */
export interface AcknowledgedWriteOwner<View, Patch> {
  readonly key: string;
  readonly save: (patch: Patch) => Promise<AtomCommandResult<View, unknown>>;
  /** Refreshes the owner's query and waits up to `timeoutMs` for its next answer. */
  readonly refreshAndWait: (timeoutMs: number) => Promise<RefreshOutcome>;
}

export interface AcknowledgedWritesSnapshot<View> {
  readonly ownerKey: string | null;
  /** The view the server returned for a save, shown until a refresh brings the query level. */
  readonly acknowledged: View | null;
  readonly status: WriteStatus;
}

const IDLE: AcknowledgedWritesSnapshot<never> = {
  ownerKey: null,
  acknowledged: null,
  status: null,
};

/**
 * Saves settings one at a time and shows what each save returned until the owner's query has
 * read it back. A refresh that does not land in `timeoutMs` turns the status to `retrying`, and
 * the refresh repeats every `retryDelayMs` until it lands, the owner changes or `dispose` runs.
 */
export function createAcknowledgedWrites<View, Patch>(
  options: {
    readonly sleep?: (ms: number) => Promise<void>;
    readonly timeoutMs?: number;
    readonly retryDelayMs?: number;
  } = {},
) {
  const sleep =
    // oxlint-disable-next-line effecttsgo/global-timers -- a Promise API for React and mobile callers, outside an Effect runtime
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? 15_000;
  const retryDelayMs = options.retryDelayMs ?? 2_000;
  const listeners = new Set<() => void>();
  let snapshot: AcknowledgedWritesSnapshot<View> = IDLE;
  // A new owner or `dispose` bumps the generation, which stops the writes started before it.
  let generation = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const publish = (next: AcknowledgedWritesSnapshot<View>) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const run = async (owner: AcknowledgedWriteOwner<View, Patch>, patch: Patch, mine: number) => {
    const current = () => mine === generation;
    if (current())
      publish({ ownerKey: owner.key, acknowledged: snapshot.acknowledged, status: "saving" });
    const result = await owner.save(patch);
    if (result._tag !== "Success") {
      if (current()) publish({ ...snapshot, status: null });
      return refusalOf(result);
    }
    if (current()) publish({ ...snapshot, acknowledged: result.value });
    let outcome = await owner.refreshAndWait(timeoutMs);
    while (outcome === "stale" && current()) {
      publish({ ...snapshot, status: "retrying" });
      await sleep(retryDelayMs);
      if (!current()) break;
      outcome = await owner.refreshAndWait(timeoutMs);
    }
    if (current()) publish({ ownerKey: owner.key, acknowledged: null, status: null });
    return null;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Resolves to the server's refusal, or null once the save is read back. */
    write: (owner: AcknowledgedWriteOwner<View, Patch>, patch: Patch): Promise<string | null> => {
      if (snapshot.ownerKey !== owner.key) {
        generation += 1;
        queue = Promise.resolve();
        publish({ ownerKey: owner.key, acknowledged: null, status: null });
      }
      const mine = generation;
      const next = queue.then(() => run(owner, patch, mine));
      queue = next.catch(() => undefined);
      return next;
    },
    /** Stops the retries of every write in flight and forgets the owner; a later write starts afresh. */
    dispose: () => {
      generation += 1;
      queue = Promise.resolve();
      publish(IDLE);
    },
  };
}

/** What the owner shows: the acknowledged view while a save waits to be read back, else the query's. */
export const shownView = <View>(
  snapshot: AcknowledgedWritesSnapshot<View>,
  ownerKey: string,
  queried: View | null,
) => (snapshot.ownerKey === ownerKey ? (snapshot.acknowledged ?? queried) : queried);

export const shownStatus = (snapshot: AcknowledgedWritesSnapshot<unknown>, ownerKey: string) =>
  snapshot.ownerKey === ownerKey ? snapshot.status : null;
