/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { useAtomValue } from "@effect/atom-react";
import { citedSources } from "@t3tools/client-runtime/fork/agent-catch-up";
import { refusalOf } from "@t3tools/client-runtime/fork/fork-settings";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AgentCatchUp, AgentCatchUpDecision } from "@t3tools/contracts/fork/agentCatchUp";
import { RefreshCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { cn } from "../lib/utils";
import { forkAgentCatchUp } from "../state/forkAgentCatchUp";
import { useAtomCommand } from "../state/use-atom-command";
import { textDirection } from "../textDirection";
import { LinkButton, Note, type OpenThread, Section } from "./ReentryParts";
import { ReentryTime } from "./ReentryTime";

/** The agent's catch-up as the server last sent it. Reading it asks for nothing. */
export const useAgentCatchUp = ({ environmentId, threadId }: ScopedThreadRef) =>
  useAtomValue(forkAgentCatchUp.catchUp(environmentId, threadId));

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

/** What changed is measured from the user's own last message, which proves no reading. */
function SinceLabel({ catchUp }: { readonly catchUp: AgentCatchUp }) {
  return (
    <>
      {catchUp.lastHumanMessageId === null
        ? "Since the thread began, "
        : "Since your last message, "}
      <ReentryTime at={catchUp.lastHumanAt} />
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
      {glance.needsYou === null ? null : line("Waiting for you", glance.needsYou)}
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

function Decision(props: {
  readonly catchUp: AgentCatchUp;
  readonly decision: AgentCatchUpDecision;
  readonly openThread: OpenThread;
}) {
  const { decision, openThread } = props;
  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-3">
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
        <Button size="xs" variant="outline" onClick={() => openThread()}>
          Reply in thread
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
  readonly openThread: OpenThread;
}) {
  const { openThread } = props;
  const { environmentId, threadId } = props.threadRef;
  const supported = useAtomValue(forkAgentCatchUp.supported(environmentId));
  const allowed = useAtomValue(forkAgentCatchUp.refresh.permissionAtom(environmentId));
  const refresh = useAtomCommand(forkAgentCatchUp.refresh, { reportFailure: false });
  const catchUp = useAgentCatchUp(props.threadRef);
  const [refusal, setRefusal] = useState<string | null>(null);
  if (!supported) return null;

  const brief = catchUp?.brief ?? null;
  const writing = catchUp?.status === "generating";
  const write = async () => {
    setRefusal(null);
    setRefusal(refusalOf(await refresh({ environmentId, input: { threadId } })));
  };
  const problem = refusal ?? (catchUp?.status === "unavailable" ? catchUp.error : null);
  return (
    <div data-testid="agent-catch-up">
      <Section
        title={
          <>
            Catch-up
            {brief !== null && catchUp?.throughAt ? (
              <span className="font-normal text-muted-foreground">
                {" · through "}
                <ReentryTime at={catchUp.throughAt} />
              </span>
            ) : null}
          </>
        }
        aside={
          writing ? (
            <span
              role="status"
              className="inline-flex h-6 shrink-0 items-center gap-1.5 text-2xs text-muted-foreground"
            >
              <Spinner size="xs" role={undefined} aria-hidden />
              {brief === null ? "Writing" : "Updating"}
            </span>
          ) : allowed ? (
            <Button size="xs" variant="ghost-muted" className="shrink-0" onClick={write}>
              <RefreshCwIcon aria-hidden />
              {brief === null ? "Generate" : "Refresh"}
            </Button>
          ) : null
        }
      >
        {problem === null ? null : (
          <p role="alert" className="text-2xs wrap-break-word text-warning-foreground">
            {brief === null ? "No catch-up was written" : "This one could not be updated"}:{" "}
            {problem}
          </p>
        )}
        {catchUp === null || brief === null ? (
          problem === null ? (
            <Note>
              {writing
                ? "Reading the whole thread. You can close this, and it will be here later."
                : "None is written yet. The messages below are the thread's own."}
            </Note>
          ) : null
        ) : (
          <>
            <Labeled label="Goal">{brief.glance.goal}</Labeled>
            <Labeled label={<SinceLabel catchUp={catchUp} />}>{brief.glance.progress}</Labeled>
            <Labeled label="Now">{brief.glance.now}</Labeled>
            <Labeled label="Next">{brief.glance.next}</Labeled>
            <Note>Written by {catchUp.model}, which can get things wrong</Note>
          </>
        )}
      </Section>
      {catchUp !== null && brief !== null && brief.decisions.length > 0 ? (
        <Section title="Needs your decision">
          <ul className="flex flex-col gap-2" data-testid="catch-up-decisions">
            {brief.decisions.map((decision) => (
              <Decision
                key={`${decision.subject}\n${decision.question}`}
                catchUp={catchUp}
                decision={decision}
                openThread={openThread}
              />
            ))}
          </ul>
        </Section>
      ) : null}
      {catchUp !== null && brief !== null && brief.fyis.length > 0 ? (
        <Section title="FYI">
          <ul className="flex flex-col gap-2" data-testid="catch-up-fyis">
            {brief.fyis.map((fyi) => (
              <li key={fyi.summary} className="min-w-0">
                <Text className="text-foreground/75">{fyi.summary}</Text>
                <div className="flex flex-wrap gap-x-3">
                  <Sources
                    catchUp={catchUp}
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
