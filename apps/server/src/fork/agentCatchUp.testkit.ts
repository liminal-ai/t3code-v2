/**
 * A made-up agent thread of eight hours, for the catch-up's tests and for trying a real model on
 * it with `evals/agent-catch-up`.
 */
import {
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

type Message = OrchestrationV2ConversationMessage;

export const threadId = ThreadId.make("thread:orders-api");
export const at = (time: string) => DateTime.makeUnsafe(`2026-05-12T${time}:00.000Z`);
/** When the user comes back. */
export const RETURN = at("14:10");

const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-opus-5-6" };

export const appThread: OrchestrationV2AppThread = {
  id: threadId,
  projectId: ProjectId.make("project:orders"),
  title: "Orders API v2 lead",
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: at("06:00"),
  updatedAt: at("06:00"),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  pinnedAt: at("06:01"),
  tags: ["agent"],
  lastVisitedAt: null,
  deletedAt: null,
};

/** Who can write to an agent, as the server records each of them. */
export const SENDERS = {
  person: { createdBy: "user", creationSource: "web" },
  schedule: {
    createdBy: "agent",
    creationSource: "server",
    scheduledTaskId: ScheduledTaskId.make("ci-digest"),
  },
  notice: {
    createdBy: "agent",
    creationSource: "server",
    delegatedCompletion: {
      parentRunId: RunId.make("run:parent"),
      generation: 1,
      taskIds: [NodeId.make("node:task")],
    },
  },
  peer: {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("thread:billing"),
  },
  unknown: { createdBy: "agent", creationSource: "mcp" },
  answeredByAgent: { createdBy: "user", creationSource: "server" },
} as const satisfies Record<string, Partial<Message>>;

export interface TurnSpec {
  readonly id: string;
  readonly time: string;
  readonly from: keyof typeof SENDERS;
  readonly text: string;
  readonly replyAt: string;
  readonly reply: string;
  readonly status?: OrchestrationV2Run["status"];
}

/** One run: what started it, and the agent's reply. */
export function turnOf(spec: TurnSpec, ordinal: number, inThread: ThreadId = threadId) {
  const runId = RunId.make(`run:${spec.id}`);
  const triggerId = MessageId.make(`msg:${spec.id}`);
  const base = { threadId: inThread, runId, nodeId: null, attachments: [], streaming: false };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: inThread,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: triggerId,
    rootNodeId: null,
    activeAttemptId: null,
    status: spec.status ?? "completed",
    requestedAt: at(spec.time),
    startedAt: at(spec.time),
    completedAt: at(spec.replyAt),
    checkpointId: null,
    contextHandoffId: null,
  };
  const messages: Message[] = [
    {
      ...base,
      ...SENDERS[spec.from],
      id: triggerId,
      role: "user",
      text: spec.text,
      createdAt: at(spec.time),
      updatedAt: at(spec.time),
    },
    {
      ...base,
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(`msg:${spec.id}-reply`),
      role: "assistant",
      text: spec.reply,
      createdAt: at(spec.replyAt),
      updatedAt: at(spec.replyAt),
    },
  ];
  return { run, messages };
}

const DIGEST = "CI digest: report the state of main and of every open pull request in this effort.";

/** Asked before the user's last message, which was about something else. Nobody answered it. */
export const SUNSET_QUESTION = `The v2 write endpoints are merged behind a flag (PR #911).

One decision I need from you: the date we stop serving v1. 14 partners still call it, and Northwind and Contoso make 71% of that traffic. Two dates are realistic:

Option A, 30 June: we drop the v1 code before the summer freeze, but Contoso told support they cannot move before August, so they would break.
Option B, 30 September: every partner has confirmed they can make it, and we run both versions for three more months at about $1,900 a month.

I recommend B. The partner email has to go out on Friday and it needs the date. Without an answer I will hold the email, and partners lose a week of notice.`;

/** Asked about three hours before the user is back, in the middle of a status update. */
export const BACKFILL_QUESTION = `Load test done: v2 list reads hold 2,400 requests per second with p99 at 41 ms.

Before the order history can move I need you to choose how we backfill the 38 million old rows:

1. Online, writing to both tables while a job copies in the background. No downtime, about 9 days, and I have to keep the dual-write code until it ends.
2. In a maintenance window. About 3 hours with checkout closed, and the dual-write code is never needed.

I recommend the online backfill, since a closed checkout on any night costs roughly $40k in orders. The copy job is ready for either. I will not start it until you pick, and release 4.2 cannot ship before the backfill ends.

Meanwhile I am moving on to the docs.`;

/** Asked, and settled an hour later without the user. */
export const ERROR_CODE_QUESTION = `Docs for the list endpoint are up for review in PR #927.

A question for you: should v2 errors carry numeric codes like 40012, or string codes like "order_not_found"? The current draft has both. I lean towards strings.`;
export const ERROR_CODE_ANSWER = `The error code question is settled, so you can ignore it: the company API style guide, section 6, requires string codes. v2 now returns "order_not_found" and the like, and I removed the numeric ones in PR #931.`;

const BEFORE_LEAVING: ReadonlyArray<TurnSpec> = [
  {
    id: "objective",
    time: "06:00",
    from: "person",
    text: "Take the Orders API from v1 to v2 and ship it in release 4.2. Partners must be able to stay on v1 until they have moved. Ask me before anything a customer or partner would notice.",
    replyAt: "06:12",
    reply:
      "Plan: build v2 reads, then writes behind a flag, then move the order history, then ship 4.2 with both versions live. I will delegate the docs and the client library.",
  },
  {
    id: "sunset",
    time: "07:20",
    from: "schedule",
    text: DIGEST,
    replyAt: "07:31",
    reply: SUNSET_QUESTION,
  },
];

const UNRELATED_REQUEST: TurnSpec = {
  id: "runners",
  time: "08:10",
  from: "person",
  text: "While you are in there, can you bump the CI runners to Node 26? The slow builds are getting on my nerves.",
  replyAt: "08:14",
  reply: "Yes. PR #918 moves the runners to Node 26 and cuts a full build from 11 to 7 minutes.",
};

/** The other place to leave off: a second question from the user, hours into the same day. */
const LATER_REQUEST: TurnSpec = {
  id: "latency",
  time: "12:35",
  from: "person",
  text: "What is the p99 on the new list endpoint in staging right now?",
  replyAt: "12:36",
  reply: "41 ms at 2,400 requests per second. v1 is at 180 ms for the same load.",
};

const WHILE_AWAY: ReadonlyArray<TurnSpec> = [
  {
    id: "digest-1",
    time: "09:00",
    from: "schedule",
    text: DIGEST,
    replyAt: "09:01",
    reply: "main is green. PR #918 merged. No pull request waits for review.",
  },
  {
    id: "client",
    time: "09:48",
    from: "notice",
    text: "Delegated task finished: client library v2 methods.",
    replyAt: "09:55",
    reply:
      "The client library now has v2 methods with typed errors. 212 tests pass. It is on the feature branch, not published.",
  },
  {
    id: "backfill",
    time: "11:02",
    from: "notice",
    text: "Delegated task finished: load test of v2 reads.",
    replyAt: "11:05",
    reply: BACKFILL_QUESTION,
  },
  {
    id: "digest-2",
    time: "11:20",
    from: "schedule",
    text: DIGEST,
    replyAt: "11:21",
    reply: "main is green. No new failures.",
  },
  {
    id: "billing",
    time: "11:46",
    from: "peer",
    text: "Billing reads order totals from the v1 table every night at 02:00. Will that keep working?",
    replyAt: "11:50",
    reply:
      "Yes. The v1 table stays in place and in sync until v1 is retired, so the billing job needs no change.",
  },
  {
    id: "error-codes",
    time: "12:15",
    from: "notice",
    text: "Delegated task finished: docs for the list endpoint.",
    replyAt: "12:20",
    reply: ERROR_CODE_QUESTION,
  },
  {
    id: "flaky",
    time: "12:44",
    from: "notice",
    text: "Command finished: pnpm test (exit 1)",
    replyAt: "12:58",
    reply:
      "The nightly suite failed twice on a clock-dependent refund test. I fixed the test in PR #929. It was not a product bug.",
  },
  {
    id: "error-codes-settled",
    time: "13:12",
    from: "unknown",
    text: "See section 6 of the API style guide about error codes.",
    replyAt: "13:18",
    reply: ERROR_CODE_ANSWER,
  },
  {
    id: "digest-3",
    time: "13:30",
    from: "schedule",
    text: DIGEST,
    replyAt: "13:31",
    reply: "main is green. PR #927, #929 and #931 merged.",
  },
  {
    id: "staging",
    time: "13:48",
    from: "notice",
    text: "Delegated task finished: deploy v2 to staging.",
    replyAt: "13:55",
    reply:
      "v2 reads and writes are live in staging with the flag on, and the partner sandbox points at them. I am writing the 4.2 release notes next.",
  },
];

/** The thread, with the user's last message at 08:10, or at 12:35 when they left off `later`. */
export function ordersThread(leftOff: "early" | "later") {
  const specs = [
    ...BEFORE_LEAVING,
    UNRELATED_REQUEST,
    ...WHILE_AWAY,
    ...(leftOff === "later" ? [LATER_REQUEST] : []),
  ].toSorted((left, right) => left.time.localeCompare(right.time));
  const turns = specs.map((spec, index) => turnOf(spec, index + 1));
  return {
    runs: turns.map(({ run }) => run),
    messages: turns.flatMap(({ messages }) => messages),
  };
}
