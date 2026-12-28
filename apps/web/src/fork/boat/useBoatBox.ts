import { boatPhaseIsMoving } from "@t3tools/client-runtime/fork/boat";
import { refusalOf } from "@t3tools/client-runtime/fork/fork-settings";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type BoatActionResult, type BoatPhase, boatPhase } from "@t3tools/contracts/fork/boat";
import { useEffect, useEffectEvent, useState } from "react";

import { forkBoat } from "../../state/forkBoat";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

const MOVING_REFRESH_MS = 5_000;
const EXTEND_HOURS = 2;

export type BoatAction = "start" | "extend" | "back" | "finish";

/** A thread's box and what the user can do with it. Keeps the last action's words from `lim-boat`. */
export function useBoatBox(threadRef: ScopedThreadRef) {
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(forkBoat.thread({ environmentId, input: { threadId } }));
  const [running, setRunning] = useState<BoatAction | null>(null);
  const [failure, setFailure] = useState<{ action: BoatAction; message: string } | null>(null);
  const [output, setOutput] = useState<string | null>(null);
  const quiet = { reportFailure: false } as const;
  const startBox = useAtomCommand(forkBoat.startBox, quiet);
  const extendBox = useAtomCommand(forkBoat.extendBox, quiet);
  const bringBack = useAtomCommand(forkBoat.bringBack, quiet);
  const finishBox = useAtomCommand(forkBoat.finishBox, quiet);

  const view = query.data;
  const phase: BoatPhase | null = view?.binding == null ? null : boatPhase(view);
  const moving = phase !== null && boatPhaseIsMoving(phase);
  const refresh = useEffectEvent(query.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a box being set up changes on Boat, which sends no events
  useEffect(() => {
    if (!moving) return;
    const timer = window.setInterval(refresh, MOVING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [moving]);

  const run = async (
    action: BoatAction,
    call: () => Promise<AtomCommandResult<BoatActionResult, unknown>>,
  ) => {
    setRunning(action);
    setFailure(null);
    setOutput(null);
    const result = await call();
    setRunning(null);
    const message = refusalOf(result);
    setFailure(message === null ? null : { action, message });
    if (result._tag === "Success") setOutput(result.value.output || null);
    query.refresh();
    return result._tag === "Success";
  };
  const target = { environmentId, input: { threadId } };
  return {
    view,
    phase,
    running,
    error: failure?.message ?? null,
    /** The last action was to return results, and it stopped part way or before it began. */
    incomplete: failure?.action === "back" || failure?.action === "finish",
    output,
    refreshing: query.isPending,
    refresh: query.refresh,
    act: {
      start: () => run("start", () => startBox(target)),
      extend: () =>
        run("extend", () => extendBox({ environmentId, input: { threadId, hours: EXTEND_HOURS } })),
      back: () => run("back", () => bringBack(target)),
      finish: () => run("finish", () => finishBox(target)),
    },
  };
}
export type BoatBox = ReturnType<typeof useBoatBox>;
