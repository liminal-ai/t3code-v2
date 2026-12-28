/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  BOAT_ACTION_SCOPE,
  BOAT_DISCARD_NOTE,
  BOAT_NOT_RETURNED_NOTE,
  BOAT_PHASE_LABELS,
  BOAT_STOPPED_NOTE,
  boatPhaseIsStopped,
  boatStartAction,
} from "@t3tools/client-runtime/fork/boat";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ChevronRightIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import { cn } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { THREAD_DETAILS_FOOT_ROW_CLASS } from "../threadDetailsFootStyles";
import { BoatBoxStatus, BoatNote, BoatSaid } from "./BoatBoxStatus";
import { type BoatBox, useBoatBox } from "./useBoatBox";

/** One foot row of the details card on a Boat thread: its box's state, and the box's few controls. */
export function ThreadBoatRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly className?: string;
}) {
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const worktreePath = useThreadShell(threadRef)?.worktreePath ?? null;
  if (worktreePath === null) return null;
  return (
    <OwnedBoatRow
      key={`${props.environmentId}\n${props.threadId}`}
      threadRef={threadRef}
      className={props.className}
    />
  );
}

function OwnedBoatRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string | undefined;
}) {
  const canAct = useEnvironmentScope(props.threadRef.environmentId, BOAT_ACTION_SCOPE);
  const boat = useBoatBox(props.threadRef);
  if (boat.phase === null) return null;
  const needsUser =
    boat.error !== null ||
    boat.phase === "setup-failed" ||
    boat.phase === "never-started" ||
    boat.phase === "unknown";
  const label = boat.running === "start" ? "Starting…" : BOAT_PHASE_LABELS[boat.phase];
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Boat: ${label}`}
            data-testid="thread-details-boat-row"
            className={cn(
              THREAD_DETAILS_FOOT_ROW_CLASS,
              "group cursor-pointer gap-2 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
              props.className,
            )}
          />
        }
      >
        <span className="min-w-0 flex-1 truncate text-start text-muted-foreground group-hover:text-foreground group-data-popup-open:text-foreground">
          Boat
        </span>
        <span
          className={cn(
            "shrink-0 font-medium",
            needsUser
              ? "text-warning-foreground"
              : boat.phase === "usable"
                ? "text-foreground/80"
                : "text-muted-foreground",
          )}
        >
          {label}
        </span>
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
          <ChevronRightIcon className="size-3.5 text-muted-foreground" />
        </span>
      </PopoverTrigger>
      <PopoverPopup side="left" align="end" sideOffset={16} className="w-88">
        <BoatBoxControls threadRef={props.threadRef} boat={boat} canAct={canAct} />
      </PopoverPopup>
    </Popover>
  );
}

function BoatBoxControls(props: {
  readonly threadRef: ScopedThreadRef;
  readonly boat: BoatBox;
  readonly canAct: boolean;
}) {
  const { threadRef, boat, canAct } = props;
  const { view, phase, running, act } = boat;
  if (view === null || phase === null) return null;
  const start = boatStartAction(view);
  const up = phase === "usable" || phase === "setup-failed";
  const disabled = !canAct || running !== null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <PopoverTitle>Boat box</PopoverTitle>
        <Button size="xs" variant="ghost" disabled={boat.refreshing} onClick={boat.refresh}>
          {boat.refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      <BoatBoxStatus threadRef={threadRef} view={view} />
      {start?.hint ? <BoatNote>{start.hint}</BoatNote> : null}
      {boatPhaseIsStopped(phase) ? (
        <BoatNote>
          {BOAT_STOPPED_NOTE} {BOAT_DISCARD_NOTE}
        </BoatNote>
      ) : null}
      {phase === "gone" ? (
        <BoatNote>
          This thread&apos;s box was deleted. If you need another, ask the agent, because it is
          billed as a new box.
        </BoatNote>
      ) : null}
      {up ? (
        <BoatNote>
          Return results writes the files the box changed into this worktree, without moving your
          branch. Finish &amp; stop does that, then stops the box with its disk kept.
        </BoatNote>
      ) : null}
      {start || up ? (
        <div className="flex flex-wrap gap-1.5">
          {start ? (
            <Button size="xs" disabled={disabled} onClick={() => act.start()}>
              {running === "start" ? "Starting…" : start.label}
            </Button>
          ) : null}
          {up ? (
            <>
              <Button size="xs" variant="outline" disabled={disabled} onClick={() => act.extend()}>
                {running === "extend" ? "Extending…" : "Extend +2h"}
              </Button>
              <Button size="xs" variant="outline" disabled={disabled} onClick={() => act.back()}>
                {running === "back" ? "Returning…" : "Return results"}
              </Button>
              <Button size="xs" variant="outline" disabled={disabled} onClick={() => act.finish()}>
                {running === "finish" ? "Finishing…" : "Finish & stop"}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {boat.notReturned ? <BoatNote>{BOAT_NOT_RETURNED_NOTE}</BoatNote> : null}
      {boat.error ? <BoatSaid tone="error">{boat.error}</BoatSaid> : null}
      {boat.output ? <BoatSaid tone="note">{boat.output}</BoatSaid> : null}
    </div>
  );
}
