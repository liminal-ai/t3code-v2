/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  BOAT_DISCARD_NOTE,
  BOAT_NOT_RETURNED_NOTE,
  BOAT_STOPPED_NOTE,
  boatPhaseIsStopped,
} from "@t3tools/client-runtime/fork/boat";
import { boatPhase } from "@t3tools/contracts/fork/boat";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { BoatBoxStatus, BoatNote, BoatSaid } from "./BoatBoxStatus";
import { type BoatBoxPurpose, useBoatBoxQuestion } from "./boatBoxQuestion";
import { useBoatBox } from "./useBoatBox";

const COPY: Readonly<Record<BoatBoxPurpose, { title: string; act: string; worktree: string }>> = {
  archive: {
    title: "Archive a thread that has a Boat box?",
    act: "archive",
    worktree: "Archiving leaves the box and the worktree as they are.",
  },
  delete: {
    title: "Delete a thread that has a Boat box?",
    act: "delete thread",
    worktree:
      "The box belongs to the thread's worktree, so the worktree stays for as long as the box exists.",
  },
};
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function BoatArchiveDialogHost() {
  const question = useBoatBoxQuestion((state) => state.question);
  return question === null ? null : (
    <BoatArchiveDialog
      key={`${question.threadRef.environmentId}\n${question.threadRef.threadId}\n${question.purpose}`}
      question={question}
    />
  );
}

type Question = NonNullable<ReturnType<typeof useBoatBoxQuestion.getState>["question"]>;

function BoatArchiveDialog({ question }: { readonly question: Question }) {
  const boat = useBoatBox(question.threadRef);
  const view = boat.view?.binding == null ? question.view : boat.view;
  const phase = boatPhase(view);
  const copy = COPY[question.purpose];
  const finishing = boat.running === "finish";
  // The user can delete the box from its command line while this is open.
  const gone = phase === "gone" || phase === "never-started";
  const stopped = boatPhaseIsStopped(phase);
  const finish = async () => {
    if (await boat.act.finish()) question.answer("kept");
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => (open || finishing ? undefined : question.answer("cancelled"))}
    >
      <DialogPopup className="max-w-lg" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>
            “{question.title}” runs its commands on a Boat VM. {copy.worktree}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3">
              <BoatBoxStatus threadRef={question.threadRef} view={view} />
              <Button size="xs" variant="ghost" disabled={boat.refreshing} onClick={boat.refresh}>
                {boat.refreshing ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
            {stopped ? (
              <BoatNote>{BOAT_STOPPED_NOTE} Both are in the thread&apos;s Boat row.</BoatNote>
            ) : null}
            {!stopped && !gone ? (
              <BoatNote>
                Finishing writes the files the box changed into the worktree, without moving your
                branch, then stops the box with its disk kept.
              </BoatNote>
            ) : null}
            {gone ? null : <BoatNote>{BOAT_DISCARD_NOTE}</BoatNote>}
            {boat.notReturned ? <p className="text-sm">{BOAT_NOT_RETURNED_NOTE}</p> : null}
            {boat.error ? <BoatSaid tone="error">{boat.error}</BoatSaid> : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={finishing} onClick={() => question.answer("cancelled")}>
            Cancel
          </Button>
          {gone ? (
            <Button onClick={() => question.answer("none")}>{capitalized(copy.act)}</Button>
          ) : (
            <Button
              variant={stopped ? "default" : "outline"}
              disabled={finishing}
              onClick={() => question.answer("kept")}
            >
              {`${capitalized(copy.act)} & keep ${stopped ? "stopped box" : phase === "usable" ? "box running" : "box"}`}
            </Button>
          )}
          {stopped || gone ? null : (
            <Button disabled={finishing} onClick={() => void finish()}>
              {finishing ? "Finishing…" : `Finish & stop box, then ${copy.act}`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
