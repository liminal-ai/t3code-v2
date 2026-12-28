import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  BoatError,
  boatHasBox,
  type BoatThreadView,
  NOT_A_BOAT_THREAD,
} from "@t3tools/contracts/fork/boat";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { forkBoat } from "../../state/forkBoat";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";

/** `kept`: there is a box, running or stopped, so its worktree must stay whatever else goes. */
export type BoatBoxOutcome = "none" | "kept" | "cancelled";
export type BoatBoxPurpose = "archive" | "delete";

interface BoatBoxQuestion {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly purpose: BoatBoxPurpose;
  readonly view: BoatThreadView;
  readonly answer: (outcome: BoatBoxOutcome) => void;
}

export const useBoatBoxQuestion = create<{ readonly question: BoatBoxQuestion | null }>(() => ({
  question: null,
}));

const ask = (question: Omit<BoatBoxQuestion, "answer">) =>
  new Promise<BoatBoxOutcome>((resolve) => {
    // One question at a time: a second one leaves the first thread as it was.
    useBoatBoxQuestion.getState().question?.answer("cancelled");
    useBoatBoxQuestion.setState({
      question: {
        ...question,
        answer: (outcome) => {
          useBoatBoxQuestion.setState({ question: null });
          resolve(outcome);
        },
      },
    });
  });

const isBoatError = Schema.is(BoatError);

/** A server that cannot say whether the box is there has one that may be. */
const viewOf = (result: AtomCommandResult<BoatThreadView, unknown>): BoatThreadView | null => {
  if (result._tag === "Success") return result.value;
  const error = Option.getOrNull(Cause.findErrorOption(result.cause));
  return isBoatError(error)
    ? {
        ...NOT_A_BOAT_THREAD,
        binding: { enabled: true },
        statusError: error.message,
        lastInWorktree: true,
      }
    : null;
};

/**
 * Asks what to do with a worktree's Boat box before the last thread there is put away, whichever
 * thread started the box. It asks only when `lim-boat` says there is a box, or cannot say, and
 * nothing here deletes one.
 */
export function useSettleBoatBox() {
  const readThread = useAtomQueryRunner(forkBoat.thread, { reportFailure: false, refresh: true });
  return async (input: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string;
    readonly worktreePath: string | null;
    readonly purpose: BoatBoxPurpose;
    /** The worktree would go with the thread, even an archived one. */
    readonly orphansWorktree?: boolean;
  }): Promise<BoatBoxOutcome> => {
    if (!input.worktreePath) return "none";
    const target = {
      environmentId: input.threadRef.environmentId,
      input: { threadId: input.threadRef.threadId },
    };
    // A thread is put on Boat only as it launches, so one known not to be needs no round trip.
    const known = AsyncResult.getOrElse(appAtomRegistry.get(forkBoat.thread(target)), () => null);
    if (known !== null && known.binding === null) return "none";
    const view = viewOf(await readThread(target));
    if (view === null || !boatHasBox(view)) return "none";
    // Another thread there still shows the box, and is asked about it in its turn.
    if (!view.lastInWorktree && input.orphansWorktree !== true) return "none";
    return ask({
      threadRef: input.threadRef,
      title: input.title,
      purpose: input.purpose,
      view,
    });
  };
}
