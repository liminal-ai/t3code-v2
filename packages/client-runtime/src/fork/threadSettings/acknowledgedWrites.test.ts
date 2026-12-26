import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AtomCommandResult } from "../../state/runtime.ts";
import {
  type AcknowledgedWriteOwner,
  createAcknowledgedWrites,
  shownStatus,
  shownView,
} from "./acknowledgedWrites.ts";
import { refreshAndWait } from "./forkSettings.ts";

type View = { readonly compactAt: number };
type Patch = { readonly compactAt: number };
type Answer = "waiting" | "failing" | View;

/** One owner's settings query, which answers from `server` each time it reads. */
const makeOwner = (registry: AtomRegistry.AtomRegistry, key: string, held: View) => {
  const server = Atom.make<Answer>(held);
  const query = Atom.make((get): AsyncResult.AsyncResult<View, string> => {
    const answer = get(server);
    if (answer === "waiting") return AsyncResult.initial(true);
    if (answer === "failing") return AsyncResult.failure(Cause.fail("offline"));
    return AsyncResult.success(answer);
  });
  const unmount = registry.mount(query);
  const saves: Patch[] = [];
  let refreshes = 0;
  const pending: Array<(result: AtomCommandResult<View, unknown>) => void> = [];
  const owner: AcknowledgedWriteOwner<View, Patch> = {
    key,
    save: (patch) => {
      saves.push(patch);
      return new Promise((resolve) => pending.push(resolve));
    },
    refreshAndWait: (timeoutMs) => {
      refreshes += 1;
      return refreshAndWait({ registry, atom: query, timeoutMs });
    },
  };
  return {
    owner,
    saves,
    queried: () => AsyncResult.getOrElse(registry.get(query), () => null),
    refreshes: () => refreshes,
    answer: (next: Answer) => registry.set(server, next),
    acknowledge: (view: View) => pending.shift()!(AsyncResult.success(view)),
    refuse: (message: string) =>
      pending.shift()!(AsyncResult.failure(Cause.fail(new Error(message)))),
    unmount,
  };
};

describe("acknowledged writes", () => {
  let registry: AtomRegistry.AtomRegistry;
  beforeEach(() => {
    vi.useFakeTimers();
    registry = AtomRegistry.make();
  });
  afterEach(() => {
    registry.dispose();
    vi.useRealTimers();
  });

  it("saves one patch at a time and shows each save's reply until the query reads it back", async () => {
    const thread = makeOwner(registry, "env:thread", { compactAt: 700 });
    const writes = createAcknowledgedWrites<View, Patch>();
    thread.answer("waiting");

    const first = writes.write(thread.owner, { compactAt: 650 });
    const second = writes.write(thread.owner, { compactAt: 600 });
    await vi.advanceTimersByTimeAsync(0);
    expect(thread.saves).toEqual([{ compactAt: 650 }]);
    expect(writes.getSnapshot().status).toBe("saving");

    thread.acknowledge({ compactAt: 650 });
    await vi.advanceTimersByTimeAsync(0);
    expect(shownView(writes.getSnapshot(), "env:thread", thread.queried())).toEqual({
      compactAt: 650,
    });
    expect(writes.getSnapshot().status).toBe("saving");
    expect(thread.saves).toHaveLength(1);

    thread.answer({ compactAt: 650 });
    await expect(first).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(thread.saves).toEqual([{ compactAt: 650 }, { compactAt: 600 }]);

    thread.answer("waiting");
    thread.acknowledge({ compactAt: 600 });
    await vi.advanceTimersByTimeAsync(0);
    thread.answer({ compactAt: 600 });
    await expect(second).resolves.toBeNull();
    expect(writes.getSnapshot()).toEqual({
      ownerKey: "env:thread",
      acknowledged: null,
      status: null,
    });
    expect(shownView(writes.getSnapshot(), "env:thread", thread.queried())).toEqual({
      compactAt: 600,
    });
  });

  it("returns the server's refusal and asks for no refresh", async () => {
    const thread = makeOwner(registry, "env:thread", { compactAt: 700 });
    const writes = createAcknowledgedWrites<View, Patch>();
    const write = writes.write(thread.owner, { compactAt: 2_000 });
    await vi.advanceTimersByTimeAsync(0);
    thread.refuse("Limbase refused the policy.");
    await expect(write).resolves.toBe("Limbase refused the policy.");
    expect(writes.getSnapshot().status).toBeNull();
    expect(thread.refreshes()).toBe(0);
  });

  it("turns to retrying when a refresh takes 15 seconds, then retries every 2 seconds until one lands", async () => {
    const thread = makeOwner(registry, "env:thread", { compactAt: 700 });
    const writes = createAcknowledgedWrites<View, Patch>();
    thread.answer("waiting");
    const write = writes.write(thread.owner, { compactAt: 650 });
    await vi.advanceTimersByTimeAsync(0);
    thread.acknowledge({ compactAt: 650 });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(writes.getSnapshot().status).toBe("saving");
    await vi.advanceTimersByTimeAsync(1);
    expect(writes.getSnapshot().status).toBe("retrying");
    expect(shownView(writes.getSnapshot(), "env:thread", thread.queried())).toEqual({
      compactAt: 650,
    });

    thread.answer("failing");
    const failedAt = thread.refreshes();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(thread.refreshes() - failedAt).toBe(3);
    expect(writes.getSnapshot().status).toBe("retrying");

    thread.answer({ compactAt: 650 });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(write).resolves.toBeNull();
    expect(writes.getSnapshot().status).toBeNull();
  });

  it("drops the last owner's state and retries on a write for another owner", async () => {
    const first = makeOwner(registry, "env:first", { compactAt: 700 });
    const second = makeOwner(registry, "env:second", { compactAt: 700 });
    const writes = createAcknowledgedWrites<View, Patch>();
    first.answer("waiting");
    const firstWrite = writes.write(first.owner, { compactAt: 650 });
    await vi.advanceTimersByTimeAsync(0);
    first.acknowledge({ compactAt: 650 });
    await vi.advanceTimersByTimeAsync(0);

    const secondWrite = writes.write(second.owner, { compactAt: 600 });
    expect(shownStatus(writes.getSnapshot(), "env:first")).toBeNull();
    expect(shownView(writes.getSnapshot(), "env:first", first.queried())).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.saves).toEqual([{ compactAt: 600 }]);
    expect(shownStatus(writes.getSnapshot(), "env:second")).toBe("saving");

    await vi.advanceTimersByTimeAsync(60_000);
    await expect(firstWrite).resolves.toBeNull();
    expect(first.refreshes()).toBe(1);
    expect(shownStatus(writes.getSnapshot(), "env:second")).toBe("saving");

    second.acknowledge({ compactAt: 600 });
    await expect(secondWrite).resolves.toBeNull();
    expect(writes.getSnapshot()).toEqual({
      ownerKey: "env:second",
      acknowledged: null,
      status: null,
    });
  });

  it("stops retrying once disposed, and takes a later write afresh", async () => {
    const thread = makeOwner(registry, "env:thread", { compactAt: 700 });
    const writes = createAcknowledgedWrites<View, Patch>();
    thread.answer("failing");
    const write = writes.write(thread.owner, { compactAt: 650 });
    await vi.advanceTimersByTimeAsync(0);
    thread.acknowledge({ compactAt: 650 });
    await vi.advanceTimersByTimeAsync(0);
    expect(writes.getSnapshot().status).toBe("retrying");

    writes.dispose();
    const refreshes = thread.refreshes();
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(write).resolves.toBeNull();
    expect(thread.refreshes()).toBe(refreshes);
    expect(writes.getSnapshot()).toEqual({ ownerKey: null, acknowledged: null, status: null });

    thread.answer({ compactAt: 650 });
    const again = writes.write(thread.owner, { compactAt: 640 });
    await vi.advanceTimersByTimeAsync(0);
    expect(writes.getSnapshot().status).toBe("saving");
    thread.acknowledge({ compactAt: 640 });
    await expect(again).resolves.toBeNull();
  });
});
