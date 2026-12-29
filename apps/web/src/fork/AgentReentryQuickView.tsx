/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AgentShellQuickView,
  type AgentShellQuickViewInput,
  selectAgentShellQuickView,
} from "@t3tools/client-runtime/fork/agent-reentry";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { QuoteIcon } from "lucide-react";
import { type ReactNode, useEffect } from "react";

import { ThreadHoverCard } from "../components/ThreadHoverCard";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { AgentCatchUpGlance, useHeldCatchUp } from "./AgentCatchUp";
import { recordCatchUpOnCard, toggleAgentReentryPanel } from "./agentReentryPanel";
import { ReentryTime } from "./ReentryTime";

function Fact(props: { readonly className?: string; readonly children: ReactNode }) {
  return (
    <p className={cn("min-w-0 wrap-break-word text-foreground/75", props.className)}>
      {props.children}
    </p>
  );
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * What the sidebar already knows about an agent, a line for each thing it knows. Beside its
 * messages, it leaves out what they show in full.
 */
export function AgentReentryFacts(props: {
  readonly view: AgentShellQuickView;
  readonly beside?: "nothing" | "messages";
  /** The catch-up's own lines. They replace what T3 Code can only date. */
  readonly glance?: ReactNode;
}) {
  const { view, glance } = props;
  const alone = props.beside !== "messages";
  const dated = alone && !glance;
  const work = [
    view.runningSubagents > 0 && `${countOf(view.runningSubagents, "subagent")} running`,
    view.backgroundTasks > 0 && countOf(view.backgroundTasks, "background task"),
  ].filter((part) => part !== false);
  return (
    <>
      {alone
        ? view.openRequests.map((request) => (
            <Fact key={request.id} className="font-medium text-warning-foreground">
              {request.label} open
              {request.since ? (
                <>
                  {" since "}
                  <ReentryTime at={request.since} />
                </>
              ) : null}
            </Fact>
          ))
        : null}
      {glance}
      <Fact>
        {view.run.label}
        {view.run.endedAt ? (
          <>
            {" "}
            <ReentryTime at={view.run.endedAt} />
          </>
        ) : null}
        {view.run.endedAfterLastVisit === true ? ", after the last recorded visit" : null}
      </Fact>
      {view.problem ? (
        <Fact className="line-clamp-2 text-error-foreground">
          {view.problem.label}: {view.problem.detail}
        </Fact>
      ) : null}
      {view.goal && !glance ? (
        <Fact className="line-clamp-2">
          Goal, {view.goal.status.replaceAll("_", " ")}: {view.goal.objective}
        </Fact>
      ) : null}
      {work.length > 0 ? <Fact>{work.join(", ")}</Fact> : null}
      {dated && view.lastUserMessageAt ? (
        <Fact>
          Last user message <ReentryTime at={view.lastUserMessageAt} />
        </Fact>
      ) : null}
      {view.lastVisitedAt === null && !glance ? <Fact>No visit recorded yet</Fact> : null}
      {dated && view.lastVisitedAt ? (
        <Fact>
          Last recorded visit <ReentryTime at={view.lastVisitedAt} />
        </Fact>
      ) : null}
    </>
  );
}

/** Opens the details as the row's own button does, which anchors them and gets the focus back. */
function openDetails(threadKey: string, threadRef: ScopedThreadRef) {
  const button = document.querySelector<HTMLElement>(
    `[data-sidebar-row="${CSS.escape(threadKey)}"] [data-agent-reentry]`,
  );
  if (button) toggleAgentReentryPanel(threadRef, button);
}

interface QuickViewProps {
  readonly thread: AgentShellQuickViewInput &
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;
  readonly projectName: string | null;
}

/**
 * An agent row's hover and focus card. It reads the row's own shell and the catch-up the app
 * already holds, and fetches nothing. One card serves every row, so each agent gets its own state.
 */
export function AgentReentryQuickView(props: QuickViewProps) {
  const threadRef = scopeThreadRef(props.thread.environmentId, props.thread.id);
  const threadKey = scopedThreadKey(threadRef);
  return <QuickView key={threadKey} {...props} threadKey={threadKey} threadRef={threadRef} />;
}

function QuickView(
  props: QuickViewProps & { readonly threadKey: string; readonly threadRef: ScopedThreadRef },
) {
  const { thread, threadKey, threadRef } = props;
  const view = selectAgentShellQuickView(thread);
  const { held, live, stale } = useHeldCatchUp(threadRef);
  const writing = live?.status === "generating";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the panel's store which words are on screen, for the details to open on
  useEffect(() => (held ? recordCatchUpOnCard(threadKey, held) : undefined), [held, threadKey]);
  return (
    <ThreadHoverCard
      title={thread.title}
      footer={
        <div className="flex flex-col items-start gap-2 border-t border-border/60 pt-2 pl-0.5 text-2xs text-muted-foreground">
          {held?.throughAt ? (
            <>
              <p>
                Catch-up by {held.model}, through <ReentryTime at={held.throughAt} />
                {stale === "newer"
                  ? ". A newer one is ready"
                  : stale === "dropped"
                    ? ". Now outdated"
                    : writing
                      ? ", updating now"
                      : null}
              </p>
              <Button size="xs" variant="outline" onClick={() => openDetails(threadKey, threadRef)}>
                <QuoteIcon aria-hidden />
                Keep open to cite
              </Button>
            </>
          ) : (
            <p>
              Status only. Inspect the agent for recent messages and background updates.
              {writing ? " A catch-up is being written." : null}
            </p>
          )}
        </div>
      }
    >
      {props.projectName ? <p className="min-w-0 truncate">{props.projectName}</p> : null}
      {view ? (
        <AgentReentryFacts
          view={view}
          glance={held?.brief ? <AgentCatchUpGlance catchUp={held} /> : null}
        />
      ) : null}
    </ThreadHoverCard>
  );
}
