/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type AgentExpandedReentry,
  type AgentShellQuickView,
  type ReentryAutomatedGroup,
  type ReentryMessage,
  type ReentryNoticeUpdates,
  type ReentryTurn,
  selectAgentExpandedReentry,
  selectAgentShellQuickView,
} from "@t3tools/client-runtime/fork/agent-reentry";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTitle } from "../components/ui/popover";
import { Sheet, SheetPopup, SheetTitle } from "../components/ui/sheet";
import { useSidebarMobile } from "../components/ui/sidebar";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { openAssistantCitation } from "../lib/assistantCitationNavigation";
import { cn } from "../lib/utils";
import { useThreadShell } from "../state/entities";
import { useEnvironmentThread } from "../state/threads";
import { textDirection } from "../textDirection";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { AgentReentryFacts } from "./AgentReentryQuickView";
import {
  clearClosedAgentReentryPanel,
  closeAgentReentryPanel,
  useAgentReentryPanel,
} from "./agentReentryPanel";
import { findableQuote } from "./findableQuote";
import { ReentryTime } from "./ReentryTime";

/** Opens the agent's thread, scrolled to `reply` when given. */
type OpenThread = (reply?: ReentryMessage | null) => void;

/** What a link to `reply` can find in the thread. Without it, the link opens the thread alone. */
const originalQuote = (reply: ReentryMessage | null) =>
  reply?.role === "assistant" ? findableQuote(reply.text) : null;

const LINK_CLASS_NAME =
  "cursor-pointer rounded-sm text-2xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring not-pointer-fine:py-2 not-pointer-fine:text-xs";

/** Text past these is folded. About what fits the panel's width before the clamp cuts it. */
const FOLDS_PAST = { short: { length: 220, lines: 4 }, long: { length: 360, lines: 6 } };

function Excerpt({
  text,
  size = "short",
}: {
  readonly text: string;
  readonly size?: "short" | "long";
}) {
  const [expanded, setExpanded] = useState(false);
  // Folded text drops its blank lines, so the clamp spends its lines on words.
  const folded = text.replaceAll(/\n\s*\n/gu, "\n");
  const long =
    text.length > FOLDS_PAST[size].length || folded.split("\n").length > FOLDS_PAST[size].lines;
  return (
    <>
      <p
        dir={textDirection(text)}
        className={cn(
          "text-xs leading-relaxed wrap-break-word whitespace-pre-wrap text-foreground/85",
          long && !expanded && (size === "long" ? "line-clamp-6" : "line-clamp-4"),
        )}
      >
        {long && !expanded ? folded : text}
      </p>
      {long ? (
        <button
          type="button"
          aria-expanded={expanded}
          className={LINK_CLASS_NAME}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show full text"}
        </button>
      ) : null}
    </>
  );
}

function Message(props: {
  readonly message: ReentryMessage;
  /** Omitted where one action already opens the messages around it. */
  readonly openThread?: OpenThread;
  readonly size?: "short" | "long";
}) {
  const { message, openThread } = props;
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-baseline justify-between gap-3 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {message.senderLabel}, <ReentryTime at={message.createdAt} />
        </span>
        {openThread ? (
          <button
            type="button"
            className={cn(LINK_CLASS_NAME, "shrink-0")}
            onClick={() => openThread(message)}
          >
            {originalQuote(message) === null ? "Open thread" : "Open original"}
          </button>
        ) : null}
      </div>
      {message.text ? (
        <Excerpt text={message.text} {...(props.size ? { size: props.size } : {})} />
      ) : null}
      {message.attachmentCount > 0 ? (
        <p className="text-2xs text-muted-foreground">
          {message.attachmentCount} attached {message.attachmentCount === 1 ? "file" : "files"}
        </p>
      ) : null}
    </div>
  );
}

function Section(props: { readonly title: ReactNode; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border/60 px-4 py-3">
      <h3 className="text-xs font-medium text-foreground">{props.title}</h3>
      {props.children}
    </section>
  );
}

function Note({ children }: { readonly children: ReactNode }) {
  return <p className="text-2xs text-muted-foreground">{children}</p>;
}

const firstLine = (text: string) => text.split("\n", 1)[0] ?? "";

function AutomatedTurn(props: { readonly turn: ReentryTurn; readonly openThread: OpenThread }) {
  const { turn } = props;
  const message = turn.reply ?? turn.trigger;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {turn.notices.length > 0 ? (
        <p className="line-clamp-3 text-xs font-medium wrap-break-word text-foreground/85">
          {turn.notices.join(", ")}
        </p>
      ) : null}
      {turn.run && turn.run.status !== "completed" ? <Note>{turn.run.label}</Note> : null}
      {turn.reply === null ? <Note>No reply recorded</Note> : null}
      {message ? <Message message={message} openThread={props.openThread} /> : null}
    </div>
  );
}

/** Opens a list that starts folded. */
function Fold(props: { readonly label: string; readonly children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={expanded}
        className={cn(LINK_CLASS_NAME, "inline-flex items-center gap-1 self-start")}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
        {props.label}
      </button>
      {expanded ? (
        <div className="flex flex-col gap-2 border-s border-border/60 ps-3">{props.children}</div>
      ) : null}
    </>
  );
}

/** Folds only what the conversation above already follows, so a later reversal stays in view. */
function NoticeUpdates(props: {
  readonly updates: ReentryNoticeUpdates;
  readonly openThread: OpenThread;
}) {
  const { afterConversation, beforeConversation, overflowCount } = props.updates;
  const turns = (updates: ReadonlyArray<ReentryTurn>) =>
    updates.map((turn) => (
      <AutomatedTurn key={turn.id} turn={turn} openThread={props.openThread} />
    ));
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="reentry-notice-updates">
      {turns(afterConversation)}
      {beforeConversation.length > 0 ? (
        <Fold label={`${beforeConversation.length} before the latest conversation`}>
          {turns(beforeConversation)}
        </Fold>
      ) : null}
      {overflowCount > 0 ? <Note>{overflowCount} older ones are in the thread</Note> : null}
    </div>
  );
}

function AutomatedGroup(props: {
  readonly group: ReentryAutomatedGroup;
  readonly openThread: OpenThread;
}) {
  const { group } = props;
  const earlierCount = group.earlierRuns.length + group.overflowEarlierRunCount;
  const name = firstLine(group.newest.trigger?.text ?? "") || "Scheduled task";
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="reentry-automated-group">
      <p className="truncate text-xs font-medium text-foreground/85" dir={textDirection(name)}>
        {name}
      </p>
      {group.newerRunsWithoutReply > 0 ? (
        <Note>
          {group.newerRunsWithoutReply === 1
            ? "1 newer run has no reply"
            : `${group.newerRunsWithoutReply} newer runs have no reply`}
        </Note>
      ) : null}
      <AutomatedTurn turn={group.newest} openThread={props.openThread} />
      {earlierCount > 0 ? (
        <Fold label={earlierCount === 1 ? "1 earlier run" : `${earlierCount} earlier runs`}>
          {group.earlierRuns.map((turn) => (
            <AutomatedTurn key={turn.id} turn={turn} openThread={props.openThread} />
          ))}
          {group.overflowEarlierRunCount > 0 ? (
            <Note>{group.overflowEarlierRunCount} older runs are in the thread</Note>
          ) : null}
        </Fold>
      ) : null}
    </div>
  );
}

function ReentrySections(props: {
  readonly reentry: AgentExpandedReentry;
  readonly hasMoreHistory: boolean;
  readonly openThread: OpenThread;
}) {
  const { reentry, openThread } = props;
  const turn = reentry.latestConversationTurn;
  const { noticeUpdates } = reentry;
  const hasNoticeUpdates =
    noticeUpdates.afterConversation.length + noticeUpdates.beforeConversation.length > 0;
  return (
    <>
      {reentry.formalRequests.length > 0 || reentry.requestsWithoutDetails > 0 ? (
        <Section title="Open requests">
          <ul className="flex flex-col gap-2" data-testid="reentry-formal-requests">
            {reentry.formalRequests.map((request) => (
              <li key={request.requestId} className="min-w-0">
                <p className="text-2xs text-warning-foreground">
                  {request.label}, <ReentryTime at={request.createdAt} />
                </p>
                {request.details.map((detail) => (
                  <Excerpt key={detail} text={detail} />
                ))}
              </li>
            ))}
          </ul>
          {reentry.requestsWithoutDetails > 0 ? (
            <Note>
              {reentry.requestsWithoutDetails === 1
                ? "1 open request has no details loaded here"
                : `${reentry.requestsWithoutDetails} open requests have no details loaded here`}
            </Note>
          ) : null}
          <Button size="xs" variant="outline" className="self-start" onClick={() => openThread()}>
            Open thread to answer
          </Button>
        </Section>
      ) : null}
      <Section title="Latest conversation">
        {turn === null ? (
          <Note>No conversation in the loaded messages</Note>
        ) : (
          <div className="flex flex-col gap-3" data-testid="reentry-conversation">
            {turn.trigger ? (
              <Message message={turn.trigger} size="long" />
            ) : (
              <Note>The message this answers is not loaded here</Note>
            )}
            {turn.reply ? (
              <Message message={turn.reply} size="long" />
            ) : (
              <Note>No reply recorded</Note>
            )}
            {turn.run && turn.run.status !== "completed" ? <Note>{turn.run.label}</Note> : null}
            {reentry.repliesAfterConversation > 0 ? (
              <Note>
                {reentry.repliesAfterConversation === 1
                  ? "1 background update came after this"
                  : `${reentry.repliesAfterConversation} background updates came after this`}
              </Note>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              className="self-start"
              onClick={() => openThread(turn.reply)}
            >
              {originalQuote(turn.reply) === null ? "Open thread" : "Open original messages"}
            </Button>
          </div>
        )}
      </Section>
      {reentry.flaggedRuns.length > 0 ? (
        <Section title="Failed or interrupted runs">
          <ul className="flex flex-col gap-2" data-testid="reentry-flagged-runs">
            {reentry.flaggedRuns.map((flagged) => {
              const message = flagged.reply ?? flagged.trigger;
              return (
                <li key={flagged.run.runId} className="min-w-0">
                  <p className="text-2xs text-error-foreground">
                    {flagged.scheduledTaskId === null ? null : "Scheduled task: "}
                    {flagged.notices.length === 0 ? null : `${flagged.notices.join(", ")}: `}
                    {flagged.run.label} <ReentryTime at={flagged.at} />
                  </p>
                  {message ? <Message message={message} openThread={openThread} /> : null}
                </li>
              );
            })}
          </ul>
          {reentry.overflowFlaggedRunCount > 0 ? (
            <Note>{reentry.overflowFlaggedRunCount} older ones are in the thread</Note>
          ) : null}
        </Section>
      ) : null}
      {hasNoticeUpdates || reentry.automatedGroups.length > 0 ? (
        <Section title="Background updates">
          <div className="flex flex-col gap-3">
            {hasNoticeUpdates ? (
              <NoticeUpdates updates={noticeUpdates} openThread={openThread} />
            ) : null}
            {reentry.automatedGroups.map((group) => (
              <AutomatedGroup key={group.scheduledTaskId} group={group} openThread={openThread} />
            ))}
          </div>
          {reentry.overflowTaskCount > 0 ? (
            <Note>
              {reentry.overflowTaskCount === 1
                ? "1 more scheduled task posted in the thread"
                : `${reentry.overflowTaskCount} more scheduled tasks posted in the thread`}
            </Note>
          ) : null}
        </Section>
      ) : null}
      {reentry.visitAnchor ? (
        <Section
          title={
            <>
              {reentry.visitAnchor.label}, <ReentryTime at={reentry.visitAnchor.visitedAt} />
            </>
          }
        >
          <div data-testid="reentry-visit-anchor">
            {reentry.visitAnchor.message ? (
              <Message message={reentry.visitAnchor.message} openThread={openThread} />
            ) : (
              <Note>No loaded message is that old</Note>
            )}
          </div>
        </Section>
      ) : null}
      {props.hasMoreHistory ? (
        <div className="border-t border-border/60 px-4 py-3">
          <Note>Older messages are in the thread, not here</Note>
        </div>
      ) : null}
    </>
  );
}

/** Loads the whole thread while it is mounted, so only an open panel may render it. */
function ReentryDetails(props: {
  readonly threadRef: ScopedThreadRef;
  readonly view: AgentShellQuickView;
  readonly openThread: OpenThread;
}) {
  const state = useEnvironmentThread(props.threadRef.environmentId, props.threadRef.threadId);
  const projection = Option.getOrNull(state.data);
  const facts = (
    <div className="flex flex-col gap-1 px-4 pb-3 text-xs">
      <AgentReentryFacts view={props.view} beside={projection === null ? "nothing" : "messages"} />
    </div>
  );
  if (projection === null) {
    return (
      <>
        {facts}
        <div role="status" className="border-t border-border/60 px-4 py-3">
          <Note>
            {Option.isSome(state.error) || state.status === "deleted"
              ? "Could not load recent messages. Open the thread to try again."
              : "Loading recent messages"}
          </Note>
        </div>
      </>
    );
  }
  return (
    <>
      {facts}
      {state.status === "live" ? null : (
        <div role="status" className="border-t border-border/60 px-4 py-3">
          <Note>Showing saved messages. Newer ones may be missing.</Note>
        </div>
      )}
      <ReentrySections
        reentry={selectAgentExpandedReentry({
          projection,
          lastVisitedAt: props.view.lastVisitedAt,
        })}
        hasMoreHistory={state.history.hasMoreHistory}
        openThread={props.openThread}
      />
    </>
  );
}

function ReentryPanel({
  threadRef,
  thread,
  title,
  panelRef,
  className,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  /** The dialog's own title element, so it names the dialog. */
  readonly title: ReactNode;
  readonly panelRef: RefObject<HTMLDivElement | null>;
  readonly className?: string;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const view = selectAgentShellQuickView({ ...thread, lastVisitedAt: lastVisitedAt ?? null });
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const openThread: OpenThread = (reply) => {
    closeAgentReentryPanel();
    if (isMobile) setOpenMobile(false);
    // A quote link scrolls to its reply and loads older history to reach it. It needs a reply.
    const quote = originalQuote(reply ?? null);
    if (!reply || quote === null) {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
      return;
    }
    openAssistantCitation(
      navigate,
      {
        version: 1,
        ...threadRef,
        messageId: reply.id,
        text: quote,
        start: 0,
        end: quote.length,
        prefix: "",
        suffix: "",
      },
      null,
    );
  };
  // Unpinned while its panel was open.
  if (view === null) return null;
  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      data-testid="agent-reentry-panel"
      className={cn("flex min-h-0 flex-col outline-none", className)}
    >
      <header className="shrink-0 px-4 pt-3 pb-2">{title}</header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ReentryDetails threadRef={threadRef} view={view} openThread={openThread} />
      </div>
      <footer className="flex shrink-0 justify-end border-t border-border/60 px-4 py-2.5">
        <Button size="xs" variant="ghost" onClick={() => openThread()}>
          Open thread
        </Button>
      </footer>
    </div>
  );
}

/**
 * The roster's one panel, beside the agent whose button opened it: a popover, or a sheet on a
 * phone. Its content mounts only while it is open, and that is what loads the thread.
 */
export function AgentReentryExpandedPopover() {
  const { open, target } = useAgentReentryPanel();
  const thread = useThreadShell(target?.threadRef ?? null);
  const isPhone = useMediaQuery("max-md");
  // Its first control sits below the messages, which load after it opens.
  const panelRef = useRef<HTMLDivElement>(null);
  if (target === null || thread === null) return null;
  const { threadRef, button } = target;
  const key = scopedThreadKey(threadRef);
  const title = (
    <span className="block truncate leading-snug" dir={textDirection(thread.title)}>
      {thread.title}
    </span>
  );
  if (isPhone) {
    return (
      <Sheet
        key={key}
        open={open}
        onOpenChange={(next) => !next && closeAgentReentryPanel()}
        onOpenChangeComplete={clearClosedAgentReentryPanel}
      >
        <SheetPopup
          side="bottom"
          className="max-h-[85dvh] min-h-[50dvh]"
          initialFocus={panelRef}
          finalFocus={() => button}
        >
          <ReentryPanel
            panelRef={panelRef}
            threadRef={threadRef}
            thread={thread}
            title={<SheetTitle className="me-10">{title}</SheetTitle>}
            className="flex-1 pb-safe"
          />
        </SheetPopup>
      </Sheet>
    );
  }
  return (
    <Popover
      key={key}
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        // The button toggles, so its press must not close the panel just before its click.
        if (details.event.target instanceof Node && button.contains(details.event.target)) {
          details.cancel();
          return;
        }
        closeAgentReentryPanel();
      }}
      onOpenChangeComplete={clearClosedAgentReentryPanel}
    >
      <PopoverPopup
        side="right"
        align="start"
        padding="none"
        width="lg"
        anchor={button.closest<HTMLElement>("[data-sidebar-row]")}
        initialFocus={panelRef}
        finalFocus={() => button}
      >
        <ReentryPanel
          panelRef={panelRef}
          threadRef={threadRef}
          thread={thread}
          title={<PopoverTitle>{title}</PopoverTitle>}
          // The popover is placed once, for the height it opens at, before the messages load.
          className="h-[min(32rem,calc(100dvh-1.5rem))]"
        />
      </PopoverPopup>
    </Popover>
  );
}
