/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { linkDestination } from "../../linkRequest.ts";
import type { EnvironmentThreadShell } from "../../state/models.ts";
import { derivePendingThreadRequests } from "../../state/threadRequests.ts";
import { resolveUserMessagePresentation } from "../../userMessage.ts";
import { isAgentThread } from "./threadAgents.ts";

/*
 * What an agent row may say about a thread the user is coming back to. Every label states a
 * recorded fact. A completed run is not a success, a read watermark is not proof of reading, and
 * an empty request list does not mean the agent has no question, since it can ask in prose.
 */

const RUN_STATE_LABELS: Record<Exclude<OrchestrationV2ShellThreadStatus, "idle">, string> = {
  preparing: "Run is being prepared",
  queued: "Run is queued",
  starting: "Run is starting",
  running: "Run in progress",
  waiting: "Run is waiting",
  completed: "Run ended",
  interrupted: "Run was interrupted",
  failed: "Run failed",
  cancelled: "Run was cancelled",
  rolled_back: "Run was rolled back",
};

const REQUEST_LABELS = {
  command: "Command approval",
  "file-read": "File read approval",
  "file-change": "File change approval",
  "mcp-elicitation": "Tool request",
  permission: "Permission request",
  user_input: "Question",
} as const;

type FormalRequestKind = keyof typeof REQUEST_LABELS;

/** Requests T3 answers or runs by itself, which it never shows a person as a card. */
function isFormalRequestKind(kind: string): kind is FormalRequestKind {
  return Object.hasOwn(REQUEST_LABELS, kind);
}

export type AgentShellQuickViewInput = Pick<
  EnvironmentThreadShell,
  | "pinnedAt"
  | "latestRun"
  | "goal"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "latestUserAuthoredMessageAt"
  | "lastVisitedAt"
> & {
  readonly source: Pick<
    EnvironmentThreadShell["source"],
    | "tags"
    | "status"
    | "activityRunStatus"
    | "latestRunCompletedAt"
    | "lastError"
    | "lastErrorClass"
    | "pendingRuntimeRequest"
  >;
};

/** Something that waits for the user, whichever record says so. */
export interface ReentryOpenRequest {
  readonly id: string;
  readonly label: string;
  /** Null when the record gives no time. */
  readonly since: string | null;
  /** What it asks, one entry for each question. Empty when no text is recorded or loaded. */
  readonly details: ReadonlyArray<string>;
}

export interface AgentShellQuickView {
  readonly run: {
    readonly label: string;
    /** When the latest run ended, once it has. */
    readonly endedAt: string | null;
    /** Null when either time is unknown. */
    readonly endedAfterLastVisit: boolean | null;
  };
  /** The shell names one request or card at most, without its text, beside work left to the user. */
  readonly openRequests: ReadonlyArray<ReentryOpenRequest>;
  readonly problem: { readonly label: string; readonly detail: string } | null;
  readonly goal: { readonly objective: string; readonly status: string } | null;
  readonly runningSubagents: number;
  readonly backgroundTasks: number;
  readonly lastUserMessageAt: string | null;
  readonly lastVisitedAt: string | null;
}

const nullableIso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);

/** The one request or card the shell names. A card is a secret or a machine link to give. */
function shellNamedRequest(shell: AgentShellQuickViewInput): ReentryOpenRequest[] {
  const request = shell.source.pendingRuntimeRequest;
  if (request === null || !isFormalRequestKind(request.kind)) return [];
  return [
    {
      id: request.id,
      label:
        request.userOnly === true ? "Request only you can answer" : REQUEST_LABELS[request.kind],
      since: DateTime.formatIso(request.createdAt),
      details: [],
    },
  ];
}

/** The recorded texts, without blanks and repeats. */
const texts = (...recorded: ReadonlyArray<string | undefined>) => [
  ...new Set(recorded.flatMap((text) => (text?.trim() ? [text.trim()] : []))),
];

/** Background work the agent marked as waiting on something only the user can do. */
function workLeftToUser(
  tasks: AgentShellQuickViewInput["pendingBackgroundTasks"],
): ReentryOpenRequest[] {
  const marked = new Map(
    tasks.flatMap((task) => (task.needsUserAction === true ? [[task.taskId, task] as const] : [])),
  );
  return Array.from(marked.values(), (task) => ({
    id: task.taskId,
    label: "Background work only you can finish",
    since: task.needsUserActionAt ?? null,
    details: texts(task.description ?? task.command),
  }));
}

/** An agent's card from the sidebar's own shell, with nothing fetched. Null when it is no agent. */
export function selectAgentShellQuickView(
  shell: AgentShellQuickViewInput,
): AgentShellQuickView | null {
  if (!isAgentThread(shell)) return null;
  const { source } = shell;
  const status = source.activityRunStatus ?? source.status;
  const endedAt =
    source.activityRunStatus == null ? nullableIso(source.latestRunCompletedAt) : null;
  const lastVisitedAt = shell.lastVisitedAt ?? null;
  return {
    run: {
      label:
        shell.latestRun === null && source.activityRunStatus == null
          ? "No runs recorded"
          : RUN_STATE_LABELS[status === "idle" ? "completed" : status],
      endedAt,
      endedAfterLastVisit:
        endedAt === null || lastVisitedAt === null
          ? null
          : Date.parse(endedAt) > Date.parse(lastVisitedAt),
    },
    openRequests: [...shellNamedRequest(shell), ...workLeftToUser(shell.pendingBackgroundTasks)],
    problem: source.lastError
      ? {
          label:
            source.lastErrorClass === "usage_limit" ? "Usage limit reached" : "Last recorded error",
          detail: source.lastError,
        }
      : null,
    goal: shell.goal && { objective: shell.goal.objective, status: shell.goal.status },
    runningSubagents: shell.runningSubagentCount ?? 0,
    backgroundTasks: shell.pendingBackgroundTasks.filter((task) => task.kind !== "subagent").length,
    lastUserMessageAt: shell.latestUserAuthoredMessageAt ?? null,
    lastVisitedAt,
  };
}

export interface ReentryMessage {
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachmentCount: number;
  readonly createdAt: string;
  /** Who sent it, as far as the record says. */
  readonly senderLabel: string;
}

export interface ReentryRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2Run["status"];
  readonly label: string;
}

/** Either side can be missing: a reply still to come, or a trigger that is not loaded. */
export interface ReentryTurn {
  /** The record that opened it, which no other turn shares. */
  readonly id: string;
  /** What woke the agent, oldest first. Empty when a message opened the turn. */
  readonly notices: ReadonlyArray<string>;
  readonly trigger: ReentryMessage | null;
  readonly reply: ReentryMessage | null;
  /** Null when the messages name no run. */
  readonly run: ReentryRun | null;
  readonly at: string;
}

export interface ReentryAutomatedGroup {
  readonly scheduledTaskId: string;
  /** The newest run of the task that has a reply, or its newest run when none has. */
  readonly newest: ReentryTurn;
  /** Runs of the task newer than `newest` that have no reply. */
  readonly newerRunsWithoutReply: number;
  /** The task's runs before `newest`, newest first. */
  readonly earlierRuns: ReadonlyArray<ReentryTurn>;
  readonly overflowEarlierRunCount: number;
}

/**
 * What the agent did after a notice: delegated or background work ended, a watched pull request
 * changed. T3 Code or the provider recorded each one as a notice, so no one wrote it. Newest first.
 */
export interface ReentryNoticeUpdates {
  /** Newer than the latest conversation, so any of them can reverse what it says. */
  readonly afterConversation: ReadonlyArray<ReentryTurn>;
  readonly beforeConversation: ReadonlyArray<ReentryTurn>;
  readonly overflowCount: number;
}

export interface AgentExpandedReentry {
  /** Everything the shell or the loaded thread says is waiting for the user, oldest first. */
  readonly openRequests: ReadonlyArray<ReentryOpenRequest>;
  readonly latestConversationTurn: ReentryTurn | null;
  /** Background replies newer than the latest conversation, which is then not the last word. */
  readonly repliesAfterConversation: number;
  readonly noticeUpdates: ReentryNoticeUpdates;
  readonly automatedGroups: ReadonlyArray<ReentryAutomatedGroup>;
  readonly overflowTaskCount: number;
  readonly flaggedRuns: ReadonlyArray<
    ReentryTurn & { readonly run: ReentryRun; readonly scheduledTaskId: string | null }
  >;
  readonly overflowFlaggedRunCount: number;
  readonly visitAnchor: {
    readonly label: "At last recorded visit";
    readonly visitedAt: string;
    /** Null when no loaded message is that old. */
    readonly message: ReentryMessage | null;
  } | null;
}

const MAX_NOTICE_UPDATES = 10;
const MAX_AUTOMATED_GROUPS = 3;
const MAX_EARLIER_RUNS = 10;
const MAX_FLAGGED_RUNS = 3;

/** T3 Code's own message to the agent. The server refuses these fields on what anyone else sends. */
function isWakeNotice(message: OrchestrationV2ConversationMessage): boolean {
  return message.notification !== undefined || message.delegatedCompletion !== undefined;
}

function senderLabel(message: OrchestrationV2ConversationMessage): string {
  if (message.role === "assistant") return "Agent reply";
  const { attribution, guestName } = resolveUserMessagePresentation(message);
  if (attribution === "guest") return `Guest ${guestName ?? ""}`.trim();
  if (message.scheduledTaskId !== undefined) return "Scheduled task";
  if (message.linkedSender !== undefined) {
    return `Agent thread “${message.linkedSender.title}” on a linked machine`;
  }
  if (message.senderThreadId !== undefined) return "Another agent thread";
  switch (message.creationSource) {
    case "mcp":
      return "Unknown sender through MCP or the CLI";
    case "server":
      return "T3 Code";
    case "provider":
      return "The provider";
    case "web":
    case "mobile":
      return message.createdBy === "user"
        ? `Sent from ${message.creationSource}`
        : `Unknown sender on ${message.creationSource}`;
  }
}

/**
 * What the sender wrote. The shared presentation also takes a message whose text starts like an old
 * scheduled prompt for one, and drops that line. Without a recorded task, the text stays whole.
 */
function messageText(message: OrchestrationV2ConversationMessage): string {
  const { attribution, text } = resolveUserMessagePresentation(message);
  return attribution === "automation" && message.scheduledTaskId === undefined
    ? message.text
    : text;
}

function presentMessage(message: OrchestrationV2ConversationMessage): ReentryMessage {
  return {
    id: message.id,
    role: message.role === "assistant" ? "assistant" : "user",
    text: messageText(message).trim(),
    attachmentCount: message.attachments.length,
    createdAt: DateTime.formatIso(message.createdAt),
    senderLabel: senderLabel(message),
  };
}

const presentRun = (run: OrchestrationV2Run): ReentryRun => ({
  runId: run.id,
  status: run.status,
  label: RUN_STATE_LABELS[run.status],
});

/** A turn while the record is still being read, oldest first. */
interface OpenTurn {
  readonly id: string;
  readonly openedAt: DateTime.Utc;
  readonly notices: string[];
  readonly trigger: OrchestrationV2ConversationMessage | null;
  reply: OrchestrationV2ConversationMessage | null;
  readonly run: OrchestrationV2Run | null;
}

function presentTurn(turn: OpenTurn): ReentryTurn {
  const reply = turn.reply && presentMessage(turn.reply);
  return {
    id: turn.id,
    notices: turn.notices,
    trigger: turn.trigger && presentMessage(turn.trigger),
    reply,
    run: turn.run && presentRun(turn.run),
    at: reply?.createdAt ?? DateTime.formatIso(turn.openedAt),
  };
}

interface NoticeEntry {
  readonly id: string;
  readonly runId: RunId | null;
  readonly at: DateTime.Utc;
  readonly summary: string;
}

/**
 * Every notice on record. The timeline's notification items name what happened, so they come
 * first. A notice still queued has no item yet, and only its message says that it is there.
 */
function readNotices(
  projection: OrchestrationV2ThreadProjection,
  runIdOf: (message: OrchestrationV2ConversationMessage) => RunId | null,
): NoticeEntry[] {
  const items = projection.turnItems.flatMap((item) =>
    item.type === "notification" && item.status !== "cancelled"
      ? [
          {
            id: item.id,
            runId: item.runId,
            at: item.startedAt ?? item.updatedAt,
            summary: item.summary,
          },
        ]
      : [],
  );
  const runsWithItems = new Set(items.map((item) => item.runId));
  const messages = projection.messages.flatMap((message) => {
    const runId = runIdOf(message);
    return isWakeNotice(message) && !runsWithItems.has(runId)
      ? [
          {
            id: message.id,
            runId,
            at: message.createdAt,
            summary: message.notification?.summary ?? "Delegated work ended",
          },
        ]
      : [];
  });
  return [...items, ...messages];
}

function readTurns(projection: OrchestrationV2ThreadProjection) {
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const runIdsByTrigger = new Map(projection.runs.map((run) => [run.userMessageId, run.id]));
  const runIdOf = (message: OrchestrationV2ConversationMessage) =>
    message.runId ?? runIdsByTrigger.get(message.id) ?? null;
  const runOf = (runId: RunId | null) => (runId === null ? null : (runsById.get(runId) ?? null));
  const isShown = (runId: RunId | null) => runOf(runId)?.status !== "rolled_back";

  const messages = projection.messages
    .filter(
      (message) =>
        message.role !== "system" &&
        message.idleCompaction === undefined &&
        !isWakeNotice(message) &&
        (message.text.trim() !== "" || message.attachments.length > 0) &&
        isShown(runIdOf(message)),
    )
    .map((message) => ({
      kind: "message" as const,
      at: message.createdAt,
      runId: runIdOf(message),
      message,
    }));
  const notices = readNotices(projection, runIdOf)
    .filter(({ runId }) => isShown(runId))
    .map((notice) => ({ kind: "notice" as const, ...notice }));
  const entries = [...notices, ...messages].sort(
    (left, right) => DateTime.toEpochMillis(left.at) - DateTime.toEpochMillis(right.at),
  );

  const conversation: OpenTurn[] = [];
  const noticed: OpenTurn[] = [];
  const automated = new Map<string, OpenTurn[]>();
  const firstOfRun = new Map<RunId, OpenTurn>();
  // The turns a run's next reply may answer. The record names a reply's run and not its trigger,
  // so one with several unanswered triggers answers them all, and an answered turn keeps the
  // reply it had when something new comes into its run.
  const awaiting = new Map<RunId | null, OpenTurn[]>();
  const open = (runId: RunId | null, turn: OpenTurn) => {
    if (runId !== null && !firstOfRun.has(runId)) firstOfRun.set(runId, turn);
    awaiting.set(runId, [
      ...(awaiting.get(runId) ?? []).filter(({ reply }) => reply === null),
      turn,
    ]);
  };

  for (const entry of entries) {
    const { runId } = entry;
    const start: Omit<OpenTurn, "id"> = {
      openedAt: entry.at,
      notices: [],
      trigger: null,
      reply: null,
      run: runOf(runId),
    };
    if (entry.kind === "notice") {
      // Notices that reach a run before its next reply share that reply.
      const waiting =
        runId === null
          ? undefined
          : awaiting.get(runId)?.find((turn) => turn.reply === null && turn.notices.length > 0);
      if (waiting) {
        waiting.notices.push(entry.summary);
        continue;
      }
      const turn = { ...start, id: entry.id, notices: [entry.summary] };
      noticed.push(turn);
      if (runId !== null) open(runId, turn);
      continue;
    }

    const { message } = entry;
    if (message.role === "assistant") {
      const answered = awaiting.get(runId) ?? [];
      for (const turn of answered) turn.reply = message;
      if (answered.length > 0) continue;
      // Nothing loaded says what this answers, so it stays in the conversation.
      const turn = { ...start, id: message.id, reply: message };
      conversation.push(turn);
      open(runId, turn);
      continue;
    }

    const turn = { ...start, id: message.id, trigger: message };
    const { scheduledTaskId } = message;
    if (scheduledTaskId === undefined) {
      conversation.push(turn);
      open(runId, turn);
      continue;
    }
    const taskTurns = automated.get(scheduledTaskId);
    if (taskTurns === undefined) automated.set(scheduledTaskId, [turn]);
    else taskTurns.push(turn);
    // Without a run, nothing ties a later reply to the task rather than to the conversation.
    if (runId === null) awaiting.delete(null);
    else open(runId, turn);
  }
  return {
    messages: entries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
    conversation,
    noticed,
    automated,
    firstOfRun,
  };
}

const isNewerThan = (time: string) => (turn: ReentryTurn) => Date.parse(turn.at) > Date.parse(time);

const newestFirst = (left: ReentryTurn, right: ReentryTurn) =>
  Date.parse(right.at) - Date.parse(left.at);

function presentNoticeUpdates(
  turns: readonly OpenTurn[],
  conversation: ReentryTurn | null,
): ReentryNoticeUpdates {
  const updates = turns.map(presentTurn).sort(newestFirst);
  const shown = updates.slice(0, MAX_NOTICE_UPDATES);
  const isAfter = conversation === null ? () => true : isNewerThan(conversation.at);
  return {
    afterConversation: shown.filter(isAfter),
    beforeConversation: shown.filter((turn) => !isAfter(turn)),
    overflowCount: updates.length - shown.length,
  };
}

function presentGroup(scheduledTaskId: string, turns: readonly OpenTurn[]): ReentryAutomatedGroup {
  const latest = turns.map(presentTurn).reverse();
  const newestIndex = Math.max(
    latest.findIndex((turn) => turn.reply !== null),
    0,
  );
  const earlier = latest.slice(newestIndex + 1);
  return {
    scheduledTaskId,
    newest: latest[newestIndex]!,
    newerRunsWithoutReply: newestIndex,
    earlierRuns: earlier.slice(0, MAX_EARLIER_RUNS),
    overflowEarlierRunCount: Math.max(earlier.length - MAX_EARLIER_RUNS, 0),
  };
}

/** Runs in which a secret card's agent still waits for the answer. */
const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * The secret and link cards that still wait for the user, by the server's own rule (`waitsOnUser`
 * in `ProjectionStore.ts`), and the one the shell names, which it does for one card at most and
 * for none beside an approval.
 */
function waitingCards(
  projection: OrchestrationV2ThreadProjection,
  { latestUserAuthoredMessageAt, source }: AgentShellQuickViewInput,
): ReentryOpenRequest[] {
  const cards = projection.turnItems.filter(
    (item) =>
      (item.type === "secret_request" || item.type === "link_request") && item.status === "waiting",
  );
  if (cards.length === 0) return [];
  const liveRunIds = new Set(
    projection.runs.flatMap((run) => (LIVE_RUN_STATUSES.has(run.status) ? [run.id] : [])),
  );
  const idleCompactions = new Set(
    projection.messages.flatMap((message) =>
      message.idleCompaction === undefined ? [] : [message.id],
    ),
  );
  // A link card's agent did not wait, so the user's next message or a later run moves past it.
  const movedOnAt = Math.max(
    latestUserAuthoredMessageAt ? Date.parse(latestUserAuthoredMessageAt) : 0,
    ...projection.runs.flatMap((run) =>
      run.status === "completed" && !idleCompactions.has(run.userMessageId)
        ? [DateTime.toEpochMillis(run.requestedAt)]
        : [],
    ),
  );
  return cards.flatMap((item) => {
    const askedAt = item.startedAt ?? item.updatedAt;
    const card = { id: item.id, since: DateTime.formatIso(askedAt) };
    const isNamed = String(item.id) === source.pendingRuntimeRequest?.id;
    if (item.type === "secret_request") {
      return isNamed || (item.runId !== null && liveRunIds.has(item.runId))
        ? [{ ...card, label: "Secret request", details: texts(item.label, item.reason) }]
        : [];
    }
    if (item.type !== "link_request") return [];
    if (!isNamed && movedOnAt > DateTime.toEpochMillis(askedAt)) return [];
    const target = item.url === undefined ? undefined : linkDestination(item.url);
    return [{ ...card, label: "Link request", details: texts(target, item.reason) }];
  });
}

/** The provider's own list, since the shell leaves background work out while a run is live. */
function threadBackgroundTasks({ thread, providerThreads }: OrchestrationV2ThreadProjection) {
  return providerThreads.flatMap((providerThread) =>
    thread.activeProviderThreadId === null || providerThread.id === thread.activeProviderThreadId
      ? (providerThread.pendingBackgroundTasks ?? [])
      : [],
  );
}

/** A request with no recorded time goes last. */
const askedAtMs = ({ since }: ReentryOpenRequest) =>
  since === null ? Number.POSITIVE_INFINITY : Date.parse(since);

/** Never less than the shell says: what the loaded thread does not hold shows without details. */
function selectOpenRequests(
  projection: OrchestrationV2ThreadProjection,
  shell: AgentShellQuickViewInput,
): ReentryOpenRequest[] {
  const { approvals, userInputs } = derivePendingThreadRequests(projection);
  const details = new Map<string, ReadonlyArray<string>>([
    ...approvals.map(
      ({ requestId, detail, reason }) => [requestId, texts(detail, reason)] as const,
    ),
    ...userInputs.map(
      ({ requestId, questions }) =>
        [requestId, texts(...questions.map(({ question }) => question))] as const,
    ),
  ]);
  const loaded = [
    ...projection.runtimeRequests.flatMap((request) =>
      request.status === "pending" && isFormalRequestKind(request.kind)
        ? [
            {
              id: request.id,
              label: REQUEST_LABELS[request.kind],
              since: DateTime.formatIso(request.createdAt),
              details: details.get(request.id) ?? [],
            },
          ]
        : [],
    ),
    ...waitingCards(projection, shell),
  ];
  const loadedIds = new Set<string>(loaded.map(({ id }) => id));
  return [
    ...loaded,
    ...shellNamedRequest(shell).filter(({ id }) => !loadedIds.has(id)),
    ...workLeftToUser([...threadBackgroundTasks(projection), ...shell.pendingBackgroundTasks]),
  ].sort((left, right) => askedAtMs(left) - askedAtMs(right) || 0);
}

/** An agent's recent record, from its loaded projection. Nothing here is inferred or scored. */
export function selectAgentExpandedReentry(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly shell: AgentShellQuickViewInput;
}): AgentExpandedReentry {
  const { projection, shell } = input;
  const { messages, conversation, noticed, automated, firstOfRun } = readTurns(projection);

  const lastTurn = conversation.at(-1);
  const latestConversationTurn = lastTurn === undefined ? null : presentTurn(lastTurn);

  const groups = [...automated]
    .map(([scheduledTaskId, turns]) => presentGroup(scheduledTaskId, turns))
    .sort((left, right) => newestFirst(left.newest, right.newest));
  const automatedGroups = groups.slice(0, MAX_AUTOMATED_GROUPS);

  const flagged = projection.runs
    .filter((run) => run.status === "failed" || run.status === "interrupted")
    .sort((left, right) => right.ordinal - left.ordinal);
  const flaggedRuns = flagged.slice(0, MAX_FLAGGED_RUNS).map((run) => {
    const turn = firstOfRun.get(run.id) ?? {
      id: run.id,
      openedAt: run.requestedAt,
      notices: [],
      trigger: null,
      reply: null,
      run,
    };
    return {
      ...presentTurn(turn),
      run: presentRun(run),
      scheduledTaskId: turn.trigger?.scheduledTaskId ?? null,
    };
  });

  const visitedAt = shell.lastVisitedAt ?? null;
  const visitedAtMs = visitedAt === null ? Number.NaN : Date.parse(visitedAt);
  const atVisit = messages.findLast(
    (message) => DateTime.toEpochMillis(message.createdAt) <= visitedAtMs,
  );

  return {
    openRequests: selectOpenRequests(projection, shell),
    latestConversationTurn,
    repliesAfterConversation:
      latestConversationTurn === null
        ? 0
        : [...noticed, ...[...automated.values()].flat()]
            .filter((turn) => turn.reply !== null)
            .map(presentTurn)
            .filter(isNewerThan(latestConversationTurn.at)).length,
    noticeUpdates: presentNoticeUpdates(noticed, latestConversationTurn),
    automatedGroups,
    overflowTaskCount: groups.length - automatedGroups.length,
    flaggedRuns,
    overflowFlaggedRunCount: flagged.length - flaggedRuns.length,
    visitAnchor:
      visitedAt === null || Number.isNaN(visitedAtMs)
        ? null
        : {
            label: "At last recorded visit",
            visitedAt,
            message: atVisit === undefined ? null : presentMessage(atVisit),
          },
  };
}
