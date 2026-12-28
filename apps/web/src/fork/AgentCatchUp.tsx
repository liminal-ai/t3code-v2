/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import { citedSources } from "@t3tools/client-runtime/fork/agent-catch-up";
import { refusalOf } from "@t3tools/client-runtime/fork/fork-settings";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AgentCatchUp, AgentCatchUpDecision } from "@t3tools/contracts/fork/agentCatchUp";
import { QuoteIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { cn } from "../lib/utils";
import { forkAgentCatchUp } from "../state/forkAgentCatchUp";
import { useAtomCommand } from "../state/use-atom-command";
import { textDirection } from "../textDirection";
import { decisionText } from "./agentCatchUpQuote";
import { LinkButton, Note, type OpenThread, Section } from "./ReentryParts";
import { ReentryTime } from "./ReentryTime";

/** The agent's catch-up as the server last sent it. Reading it asks for nothing. */
const useAgentCatchUp = ({ environmentId, threadId }: ScopedThreadRef) =>
  useAtomValue(forkAgentCatchUp.catchUp(environmentId, threadId));

/**
 * The catch-up on screen, which starts as `initial`, else as the first one the server has. It
 * stays as it is until the user asks for a newer one, so no words move under a selection.
 */
export function useHeldCatchUp(threadRef: ScopedThreadRef, initial: AgentCatchUp | null = null) {
  const live = useAgentCatchUp(threadRef);
  const [held, setHeld] = useState(initial);
  if (held === null && live?.brief) setHeld(live);
  const stale =
    held === null || live?.generatedAt === held.generatedAt
      ? null
      : live?.brief
        ? ("newer" as const)
        : ("dropped" as const);
  return { held, live, stale, showLatest: () => setHeld(live) };
}
export type HeldCatchUp = ReturnType<typeof useHeldCatchUp>;

/** Starts a comment on `text`, the words of the part of the catch-up named `part`. */
export type CiteCatchUp = (part: string, text: string) => void;

const WAITING_FOR_YOU = "Waiting for you";

function Text(props: { readonly className?: string; readonly children: string }) {
  return (
    <p
      dir={textDirection(props.children)}
      className={cn("text-xs leading-relaxed wrap-break-word", props.className)}
    >
      {props.children}
    </p>
  );
}

function Labeled(props: { readonly label: ReactNode; readonly children: string }) {
  return (
    <div className="min-w-0">
      <p className="text-2xs text-muted-foreground">{props.label}</p>
      <Text className="text-foreground/85">{props.children}</Text>
    </div>
  );
}

/** A part of the glance, in the words the hover card shows, with a way to cite all of it. */
function Passage(props: {
  readonly part: string;
  readonly label?: ReactNode;
  readonly cite: CiteCatchUp;
  readonly children: string;
}) {
  const { part, children: text } = props;
  return (
    <div className="group/passage relative min-w-0" data-catch-up-part={part}>
      <Labeled label={props.label ?? part}>{text}</Labeled>
      <span className="absolute end-0 top-0 opacity-0 group-hover/passage:opacity-100 has-focus-visible:opacity-100 not-pointer-fine:-top-2 not-pointer-fine:opacity-100">
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={`Cite ${part}`}
          className="not-pointer-fine:size-8"
          onClick={() => props.cite(part, text)}
        >
          <QuoteIcon aria-hidden />
        </Button>
      </span>
    </div>
  );
}

/** What changed is measured from the user's own last message, which proves no reading. */
const sincePart = ({ lastHumanMessageId }: AgentCatchUp) =>
  lastHumanMessageId === null ? "Since the thread began" : "Since your last message";

function SinceLabel({ catchUp }: { readonly catchUp: AgentCatchUp }) {
  return (
    <>
      {sincePart(catchUp)}, <ReentryTime at={catchUp.lastHumanAt} />
    </>
  );
}

/** The brief in a few lines, for a card that is only glanced at. Its caller shows live status. */
export function AgentCatchUpGlance({ catchUp }: { readonly catchUp: AgentCatchUp }) {
  const glance = catchUp.brief?.glance;
  if (glance === undefined) return null;
  const line = (label: ReactNode, text: string) => (
    <p dir={textDirection(text)} className="line-clamp-3 min-w-0 wrap-break-word">
      <span className="text-muted-foreground">{label}: </span>
      <span className="text-foreground/85">{text}</span>
    </p>
  );
  return (
    <div className="grid gap-1.5" data-testid="catch-up-glance">
      {glance.needsYou === null ? null : line(WAITING_FOR_YOU, glance.needsYou)}
      {line("Goal", glance.goal)}
      {line(<SinceLabel catchUp={catchUp} />, glance.progress)}
      {line("Now", glance.now)}
      {line("Next", glance.next)}
    </div>
  );
}

/** Links to the messages an entry cites. One that no words can find opens the thread alone. */
function Sources(props: {
  readonly catchUp: AgentCatchUp;
  readonly messageIds: ReadonlyArray<MessageId>;
  readonly openThread: OpenThread;
}) {
  const { openThread } = props;
  const sources = citedSources(props.catchUp, props.messageIds);
  const findable = sources.filter(({ quote }) => quote !== null);
  if (findable.length === 0) {
    return <LinkButton onClick={() => openThread()}>Open thread</LinkButton>;
  }
  return findable.map(({ messageId, quote, sentAt }) => (
    <LinkButton key={messageId} onClick={() => openThread({ messageId, quote })}>
      View source, <ReentryTime at={sentAt} />
    </LinkButton>
  ));
}

const DECISIONS = "Needs your decision";

function Decision(props: {
  readonly catchUp: AgentCatchUp;
  readonly decision: AgentCatchUpDecision;
  readonly cite: CiteCatchUp;
  readonly openThread: OpenThread;
}) {
  const { decision, openThread } = props;
  return (
    <li
      data-catch-up-part={DECISIONS}
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-3"
    >
      <Text className="font-medium text-foreground">{decision.subject}</Text>
      <Text className="text-foreground">{decision.question}</Text>
      {decision.whyItMatters ? (
        <Text className="text-foreground/75">{decision.whyItMatters}</Text>
      ) : null}
      {decision.options.length > 0 ? (
        <ul className="flex list-disc flex-col gap-1 ps-4 marker:text-muted-foreground">
          {decision.options.map((option) => (
            <li key={option}>
              <Text className="text-foreground/85">{option}</Text>
            </li>
          ))}
        </ul>
      ) : null}
      {decision.recommendation ? (
        <Labeled label="Recommendation">{decision.recommendation}</Labeled>
      ) : null}
      {decision.consequence ? <Labeled label="Consequence">{decision.consequence}</Labeled> : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
        <Button
          size="xs"
          variant="outline"
          onClick={() => props.cite(DECISIONS, decisionText(decision))}
        >
          <QuoteIcon aria-hidden />
          Cite and reply
        </Button>
        <Sources
          catchUp={props.catchUp}
          messageIds={decision.sourceMessageIds}
          openThread={openThread}
        />
      </div>
    </li>
  );
}

/**
 * What a model wrote about the thread, apart from everything T3 Code records itself. Nothing in
 * it counts as a request: only the thread's own requests do.
 */
export function AgentCatchUpSections(props: {
  readonly threadRef: ScopedThreadRef;
  readonly catchUp: HeldCatchUp;
  /** Runs of the thread that the catch-up on screen did not read. */
  readonly newerRuns: number;
  readonly cite: CiteCatchUp;
  readonly openThread: OpenThread;
}) {
  const { cite, newerRuns, openThread } = props;
  const { environmentId, threadId } = props.threadRef;
  const { held, live, showLatest, stale } = props.catchUp;
  const supported = useAtomValue(forkAgentCatchUp.supported(environmentId));
  const allowed = useAtomValue(forkAgentCatchUp.refresh.permissionAtom(environmentId));
  const refresh = useAtomCommand(forkAgentCatchUp.refresh, { reportFailure: false });
  const [refusal, setRefusal] = useState<string | null>(null);
  if (!supported && held === null) return null;

  const brief = held?.brief ?? null;
  const writing = live?.status === "generating";
  const write = async () => {
    setRefusal(null);
    setRefusal(refusalOf(await refresh({ environmentId, input: { threadId } })));
  };
  const problem = refusal ?? (live?.status === "unavailable" ? live.error : null);
  return (
    // Named as the source of a selection, which a citation of a message looks up by message id.
    <div data-testid="agent-catch-up" data-assistant-citation-source="agent-catch-up">
      <Section
        // What changes while the words are read changes in this one line, so they never move.
        title={
          <span className="block truncate">
            Catch-up
            {held?.throughAt ? (
              <span className="font-normal text-muted-foreground">
                {stale === "dropped"
                  ? " · outdated, through "
                  : stale === "newer" || newerRuns === 0
                    ? " · through "
                    : ` · ${newerRuns} newer ${newerRuns === 1 ? "run" : "runs"} since `}
                <ReentryTime at={held.throughAt} />
              </span>
            ) : null}
          </span>
        }
        aside={
          <div role="status" className="flex h-6 shrink-0 items-center">
            {stale === "newer" ? (
              <Button size="xs" variant="outline" onClick={showLatest}>
                <span>
                  Show newer
                  {live?.throughAt ? (
                    <>
                      , <ReentryTime at={live.throughAt} />
                    </>
                  ) : null}
                </span>
              </Button>
            ) : writing ? (
              <span className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground">
                <Spinner size="xs" role={undefined} aria-hidden />
                {brief === null ? "Writing" : "Updating"}
              </span>
            ) : allowed && supported ? (
              <Button size="xs" variant="ghost-muted" onClick={write}>
                <RefreshCwIcon aria-hidden />
                {brief === null ? "Generate" : "Refresh"}
              </Button>
            ) : null}
          </div>
        }
      >
        {held === null || brief === null ? (
          problem === null ? (
            <Note>
              {writing
                ? "Reading the whole thread. You can close this, and it will be here later."
                : "None is written yet. The messages below are the thread's own."}
            </Note>
          ) : null
        ) : (
          <>
            {brief.glance.needsYou === null ? null : (
              <Passage part={WAITING_FOR_YOU} cite={cite}>
                {brief.glance.needsYou}
              </Passage>
            )}
            <Passage part="Goal" cite={cite}>
              {brief.glance.goal}
            </Passage>
            <Passage part={sincePart(held)} label={<SinceLabel catchUp={held} />} cite={cite}>
              {brief.glance.progress}
            </Passage>
            <Passage part="Now" cite={cite}>
              {brief.glance.now}
            </Passage>
            <Passage part="Next" cite={cite}>
              {brief.glance.next}
            </Passage>
            <Note>
              Generated by {held.model}
              {held.generatedAt ? (
                <>
                  , <ReentryTime at={held.generatedAt} />
                </>
              ) : null}
              . It can get things wrong.
            </Note>
          </>
        )}
        {problem === null ? null : (
          <p role="alert" className="text-2xs wrap-break-word text-warning-foreground">
            {brief === null ? "No catch-up was written" : "This one could not be updated"}:{" "}
            {problem}
          </p>
        )}
      </Section>
      {held !== null && brief !== null && brief.decisions.length > 0 ? (
        <Section title={DECISIONS}>
          <ul className="flex flex-col gap-2" data-testid="catch-up-decisions">
            {brief.decisions.map((decision) => (
              <Decision
                key={`${decision.subject}\n${decision.question}`}
                catchUp={held}
                decision={decision}
                cite={cite}
                openThread={openThread}
              />
            ))}
          </ul>
        </Section>
      ) : null}
      {held !== null && brief !== null && brief.fyis.length > 0 ? (
        <Section title="FYI">
          <ul className="flex flex-col gap-2" data-testid="catch-up-fyis">
            {brief.fyis.map((fyi) => (
              <li key={fyi.summary} className="min-w-0" data-catch-up-part="FYI">
                <Text className="text-foreground/75">{fyi.summary}</Text>
                <div className="flex flex-wrap gap-x-3">
                  <LinkButton onClick={() => cite("FYI", fyi.summary)}>Cite</LinkButton>
                  <Sources
                    catchUp={held}
                    messageIds={fyi.sourceMessageIds}
                    openThread={openThread}
                  />
                </div>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}
