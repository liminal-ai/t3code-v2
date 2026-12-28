/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomMount } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BotIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useConnectedEnvironmentIds } from "../state/environments";
import { forkAgentCatchUp } from "../state/forkAgentCatchUp";
import { AgentReentryExpandedPopover } from "./AgentReentryExpandedPopover";

function RosterNote(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div
      data-testid="agents-empty"
      className="flex flex-col items-center gap-1.5 px-4 py-8 text-center text-xs text-sidebar-muted-foreground/80"
    >
      <BotIcon aria-hidden className="size-4 text-sidebar-muted-foreground/60" />
      <p className="font-medium">{props.title}</p>
      <p className="max-w-48 text-2xs leading-relaxed text-sidebar-muted-foreground/70">
        {props.children}
      </p>
    </div>
  );
}

/** One subscription per environment, so a row's card reads its catch-up and asks for nothing. */
function CatchUpEvents(props: { readonly environmentId: EnvironmentId }) {
  useAtomMount(forkAgentCatchUp.events(props.environmentId));
  return null;
}

/**
 * What the Agents view says around its rows: how to promote a thread when there are none, where the
 * agents are when all are hidden, how to reorder for screen readers, and where a reorder landed. It also holds the panel the rows open,
 * and follows the agents' catch-ups while the view is on screen.
 */
export function AgentsRosterNotes(props: {
  /** Every agent, hidden ones too. */
  readonly count: number;
  /** The rows of the main roster. */
  readonly listedCount: number;
  readonly announcement: string;
}) {
  const environmentIds = useConnectedEnvironmentIds();
  return (
    <>
      {environmentIds.map((environmentId) => (
        <CatchUpEvents key={environmentId} environmentId={environmentId} />
      ))}
      {props.count === 0 ? (
        <RosterNote title="No agents yet">
          Choose <span className="text-sidebar-muted-foreground">Promote to agent</span> from a
          thread’s menu to keep it here.
        </RosterNote>
      ) : props.listedCount === 0 ? (
        <RosterNote title="All agents are hidden">
          Open <span className="text-sidebar-muted-foreground">Hidden</span> below to see them. An
          agent that needs you still shows here.
        </RosterNote>
      ) : (
        <p className="sr-only">Drag an agent, or press Alt+Up or Alt+Down on it, to reorder.</p>
      )}
      <p role="status" className="sr-only">
        {props.announcement}
      </p>
      <AgentReentryExpandedPopover />
    </>
  );
}
