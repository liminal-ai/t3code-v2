/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type AgentExpandedReentry,
  type AgentShellQuickView,
  type AgentShellQuickViewInput,
  type ReentryAutomatedGroup,
  type ReentryMessage,
  type ReentryNoticeUpdates,
  type ReentryOpenRequest,
  type ReentryTurn,
  selectAgentExpandedReentry,
  selectAgentShellQuickView,
} from "@t3tools/client-runtime/fork/agent-reentry";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AgentCatchUp } from "@t3tools/contracts/fork/agentCatchUp";
import { findableQuote } from "@t3tools/shared/fork/findableQuote";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTitle } from "../components/ui/popover";
import { Sheet, SheetPopup, SheetTitle } from "../components/ui/sheet";
import { toastManager } from "../components/ui/toast";
import { useSidebarMobile } from "../components/ui/sidebar";
import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useClientSettings } from "../hooks/useSettings";
import { openAssistantCitation } from "../lib/assistantCitationNavigation";
import { restoreFocusOnThreadReenter } from "../lib/terminalFocus";
import { cn } from "../lib/utils";
import { useThreadShell } from "../state/entities";
import { useEnvironmentThread } from "../state/threads";
import { textDirection } from "../textDirection";
import { revealThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import {
  AgentCatchUpSections,
  type CiteCatchUp,
  type HeldCatchUp,
  useHeldCatchUp,
} from "./AgentCatchUp";
import { CatchUpCommentBox, useCatchUpSelection } from "./AgentCatchUpCite";
import { AgentUnsentDraft } from "./AgentUnsentDraft";
import { addQuoteToDraft, type AgentCatchUpQuote, formatCatchUpQuote } from "./agentCatchUpQuote";
import { AgentReentryFacts } from "./AgentReentryQuickView";
import {
  agentReentryPanelStays,
  clearClosedAgentReentryPanel,
  closeAgentReentryPanel,
  useAgentReentryPanel,
} from "./agentReentryPanel";
import { LinkButton, Note, type OpenThread, Section } from "./ReentryParts";
import { ReentryTime } from "./ReentryTime";

/** Where a link to `message` lands. A quote is found only in a reply. */
const spotOf = (message: ReentryMessage) => ({
  messageId: message.id,
  quote: message.role === "assistant" ? findableQuote(message.text) : null,
});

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
        <LinkButton expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : "Show full text"}
        </LinkButton>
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
  const spot = spotOf(message);
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-baseline justify-between gap-3 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {message.senderLabel}, <ReentryTime at={message.createdAt} />
        </span>
        {openThread ? (
          <LinkButton className="shrink-0" onClick={() => openThread(spot)}>
            {spot.quote === null ? "Open thread" : "Open original"}
          </LinkButton>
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
      <LinkButton
        expanded={expanded}
        className="inline-flex items-center gap-1 self-start"
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
        {props.label}
      </LinkButton>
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

/** What T3 Code itself records as waiting. It comes first, whatever a catch-up says. */
function OpenRequests(props: {
  readonly requests: ReadonlyArray<ReentryOpenRequest>;
  readonly openThread: OpenThread;
}) {
  if (props.requests.length === 0) return null;
  return (
    <Section title="Open requests">
      <ul className="flex flex-col gap-2" data-testid="reentry-open-requests">
        {props.requests.map((request) => (
          <li key={request.id} className="min-w-0">
            <p className="text-2xs text-warning-foreground">
              {request.label}
              {request.since ? (
                <>
                  , <ReentryTime at={request.since} />
                </>
              ) : null}
            </p>
            {request.details.length === 0 ? <Note>No details loaded here</Note> : null}
            {request.details.map((detail) => (
              <Excerpt key={detail} text={detail} />
            ))}
          </li>
        ))}
      </ul>
      <Button size="xs" variant="outline" className="self-start" onClick={() => props.openThread()}>
        Open thread to answer
      </Button>
    </Section>
  );
}

function ReentrySections(props: {
  readonly reentry: AgentExpandedReentry;
  readonly hasMoreHistory: boolean;
  readonly openThread: OpenThread;
}) {
  const { reentry, openThread } = props;
  const turn = reentry.latestConversationTurn;
  const replySpot = turn?.reply ? spotOf(turn.reply) : null;
  const { noticeUpdates } = reentry;
  const hasNoticeUpdates =
    noticeUpdates.afterConversation.length + noticeUpdates.beforeConversation.length > 0;
  return (
    <>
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
              onClick={() => (replySpot ? openThread(replySpot) : openThread())}
            >
              {replySpot?.quote ? "Open original messages" : "Open thread"}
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

/** The thread's own messages: folded under a brief that covers them, and in full without one. */
function Context(props: { readonly brief: boolean; readonly children: ReactNode }) {
  // A brief that arrives while the messages are read must not fold them away.
  const [expanded, setExpanded] = useState(!props.brief);
  if (!props.brief) return props.children;
  return (
    <>
      <div className="border-t border-border/60 px-4 py-3">
        <LinkButton
          expanded={expanded}
          className="inline-flex items-center gap-1"
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
          Context & original messages
        </LinkButton>
      </div>
      {expanded ? props.children : null}
    </>
  );
}

function ReentryDetails(props: {
  readonly threadRef: ScopedThreadRef;
  readonly state: ReturnType<typeof useEnvironmentThread>;
  readonly shell: AgentShellQuickViewInput;
  readonly view: AgentShellQuickView;
  readonly catchUp: HeldCatchUp;
  readonly cite: CiteCatchUp;
  readonly openThread: OpenThread;
}) {
  const { catchUp, openThread, state, threadRef } = props;
  const projection = Option.getOrNull(state.data);
  const throughRun = catchUp.held?.throughRunOrdinal ?? null;
  const reentry =
    projection === null ? null : selectAgentExpandedReentry({ projection, shell: props.shell });
  const problem =
    projection === null
      ? Option.isSome(state.error) || state.status === "deleted"
        ? "Could not load recent messages. Open the thread to try again."
        : "Loading recent messages"
      : state.status === "live"
        ? null
        : "Showing saved messages. Newer ones may be missing.";
  // Lines that go once the messages load would move the words of a catch-up as they are read.
  const dated = reentry === null && catchUp.held === null;
  return (
    <>
      <div className="flex flex-col gap-1 px-4 pb-3 text-xs">
        <AgentReentryFacts view={props.view} beside={dated ? "nothing" : "messages"} />
      </div>
      {dated ? null : (
        <OpenRequests
          requests={reentry?.openRequests ?? props.view.openRequests}
          openThread={openThread}
        />
      )}
      <AgentCatchUpSections
        threadRef={threadRef}
        catchUp={catchUp}
        newerRuns={
          projection === null || throughRun === null
            ? 0
            : projection.runs.filter(({ ordinal }) => ordinal > throughRun).length
        }
        cite={props.cite}
        openThread={openThread}
      />
      <Context brief={catchUp.held !== null}>
        {problem === null ? null : (
          <div role="status" className="border-t border-border/60 px-4 py-3">
            <Note>{problem}</Note>
          </div>
        )}
        {reentry ? (
          <ReentrySections
            reentry={reentry}
            hasMoreHistory={state.history.hasMoreHistory}
            openThread={openThread}
          />
        ) : null}
      </Context>
    </>
  );
}

/** Loads the whole thread while it is mounted, so only an open panel may render it. */
function ReentryPanel({
  threadRef,
  thread,
  catchUp: catchUpOnCard,
  title,
  panelRef,
  className,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  /** What the hover card showed, if one was open. */
  readonly catchUp: AgentCatchUp | null;
  /** The dialog's own title element, so it names the dialog. */
  readonly title: ReactNode;
  readonly panelRef: RefObject<HTMLDivElement | null>;
  readonly className?: string;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const shell = { ...thread, lastVisitedAt: lastVisitedAt ?? null };
  const view = selectAgentShellQuickView(shell);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const state = useEnvironmentThread(threadRef.environmentId, threadRef.threadId);
  const projection = Option.getOrNull(state.data);
  const catchUp = useHeldCatchUp(threadRef, catchUpOnCard);
  const [quote, setQuote] = useState<AgentCatchUpQuote | null>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const [added, setAdded] = useState<"added" | "refused" | null>(null);
  const [showsDraft, setShowsDraft] = useState(false);
  const hasDraft = useComposerDraftStore((drafts) =>
    composerDraftHasUserContent(drafts.getComposerDraft(threadRef)),
  );
  // The thread shows a question to answer in the place of the draft, as its composer decides it.
  const asks =
    projection === null
      ? thread.source.pendingRuntimeRequest?.kind === "user_input"
      : derivePendingThreadRequests(projection).userInputs.length > 0;
  const draftIsHidden = asks && hasDraft;
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const cite: CiteCatchUp = (part, text) => {
    if (catchUp.held === null) return;
    if (quote?.catchUp === catchUp.held && quote.part === part && quote.text === text) {
      // The comment under way is about these words already.
      commentRef.current?.focus({ preventScroll: true });
      return;
    }
    if (agentReentryPanelStays("cite")) return;
    setAdded(null);
    setQuote({ catchUp: catchUp.held, part, text });
  };
  const selection = useCatchUpSelection(scroller, cite);
  const addToDraft = (cited: AgentCatchUpQuote, comment: string) =>
    addQuoteToDraft(threadRef, formatCatchUpQuote(cited, comment, timestampFormat));
  const endComment = (outcome: typeof added) => {
    setQuote(null);
    setAdded(outcome);
    if (outcome !== "added") panelRef.current?.focus({ preventScroll: true });
  };
  const showThread = () => {
    if (isMobile) setOpenMobile(false);
    if (revealThreadPopout(threadRef)) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
    // Entering another thread focuses its composer. This does the same for the one on screen.
    restoreFocusOnThreadReenter(threadRef, document);
  };
  const openThread: OpenThread = (at) => {
    if (agentReentryPanelStays("open-thread")) return;
    closeAgentReentryPanel({ toThread: true });
    const quote = at?.quote ?? null;
    if (at === undefined || quote === null) return showThread();
    if (isMobile) setOpenMobile(false);
    // Scrolls to the reply, loading older history to reach it.
    openAssistantCitation(
      navigate,
      {
        version: 1,
        ...threadRef,
        messageId: at.messageId,
        text: quote,
        start: 0,
        end: quote.length,
        prefix: "",
        suffix: "",
      },
      null,
    );
  };
  /** Saves a comment whose panel is already gone, and says so where the user still looks. */
  const keepComment = (cited: AgentCatchUpQuote, comment: string) => {
    if (!addToDraft(cited, comment)) {
      toastManager.add({
        type: "error",
        title: "The draft could not take your comment",
        description: comment,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: `Added to ${thread.title}’s draft, not sent`,
      ...(asks
        ? {
            description:
              "Its question has the message box until you answer. The clock button on the agent shows the draft.",
          }
        : { actionProps: { children: "Open draft", onClick: showThread } }),
    });
  };
  // Unpinned while its panel was open.
  if (view === null) return null;
  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      data-testid="agent-reentry-panel"
      className={cn("relative flex min-h-0 flex-col outline-none", className)}
      onKeyDown={selection.onKeyDown}
    >
      <header className="shrink-0 px-4 pt-3 pb-2">{title}</header>
      <div ref={setScroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ReentryDetails
          threadRef={threadRef}
          state={state}
          shell={shell}
          view={view}
          catchUp={catchUp}
          cite={cite}
          openThread={openThread}
        />
      </div>
      {selection.menu}
      {quote === null && draftIsHidden && showsDraft ? (
        <AgentUnsentDraft threadRef={threadRef} />
      ) : null}
      {quote === null ? (
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 px-4 py-2.5">
          <div role="status" className="min-w-0">
            {added === "added" ? (
              <p className="flex min-w-0 text-xs text-foreground" dir={textDirection(thread.title)}>
                <span className="min-w-0 truncate">Added to {thread.title}</span>
                <span className="shrink-0">’s draft, not sent</span>
              </p>
            ) : added === "refused" ? (
              <p className="text-xs text-error-foreground">The draft could not take the quote</p>
            ) : catchUp.held === null || draftIsHidden ? null : (
              <Note>Select any words of the catch-up to cite them</Note>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {added === "added" || draftIsHidden ? (
              <Button
                key="draft"
                size="xs"
                variant={added === "added" ? "default" : "ghost"}
                autoFocus={added === "added"}
                {...(draftIsHidden ? { "aria-expanded": showsDraft } : {})}
                onClick={() => (draftIsHidden ? setShowsDraft(!showsDraft) : openThread())}
              >
                {draftIsHidden ? (showsDraft ? "Hide draft" : "Show draft") : "Open draft"}
              </Button>
            ) : null}
            {added === "added" ? null : (
              <Button key="thread" size="xs" variant="ghost" onClick={() => openThread()}>
                Open thread
              </Button>
            )}
          </div>
        </footer>
      ) : (
        <CatchUpCommentBox
          key={`${quote.catchUp.generatedAt}\n${quote.part}\n${quote.text}`}
          inputRef={commentRef}
          threadRef={threadRef}
          quote={quote}
          onSave={(comment) => endComment(addToDraft(quote, comment) ? "added" : "refused")}
          onLeftBehind={(comment) => keepComment(quote, comment)}
          onCancel={() => endComment(null)}
        />
      )}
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
  const { threadRef, button, catchUp, opening } = target;
  const finalFocus = () => !useAgentReentryPanel.getState().toThread && button;
  const title = (
    <span className="block truncate leading-snug" dir={textDirection(thread.title)}>
      {thread.title}
    </span>
  );
  if (isPhone) {
    return (
      <Sheet
        key={opening}
        open={open}
        onOpenChange={(next, details) => {
          if (next) return;
          if (agentReentryPanelStays(details.reason)) details.cancel();
          else closeAgentReentryPanel();
        }}
        onOpenChangeComplete={clearClosedAgentReentryPanel}
      >
        <SheetPopup
          side="bottom"
          className="max-h-[85dvh] min-h-[50dvh]"
          initialFocus={panelRef}
          finalFocus={finalFocus}
        >
          <ReentryPanel
            panelRef={panelRef}
            threadRef={threadRef}
            thread={thread}
            catchUp={catchUp}
            title={<SheetTitle className="me-10">{title}</SheetTitle>}
            className="flex-1 pb-safe"
          />
        </SheetPopup>
      </Sheet>
    );
  }
  return (
    <Popover
      key={opening}
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        // The button toggles, so its press must not close the panel just before its click.
        if (details.event.target instanceof Node && button.contains(details.event.target)) {
          details.cancel();
          return;
        }
        // The composer takes the focus when the thread behind the panel finishes loading.
        if (details.reason === "focus-out" || agentReentryPanelStays(details.reason)) {
          details.cancel();
        } else closeAgentReentryPanel();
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
        finalFocus={finalFocus}
      >
        <ReentryPanel
          panelRef={panelRef}
          threadRef={threadRef}
          thread={thread}
          catchUp={catchUp}
          title={<PopoverTitle>{title}</PopoverTitle>}
          // The popover is placed once, for the height it opens at, before the messages load.
          className="h-[min(32rem,calc(100dvh-1.5rem))]"
        />
      </PopoverPopup>
    </Popover>
  );
}
