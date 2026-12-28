import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AGENT_THREAD_TAG } from "@t3tools/client-runtime/fork/thread-agents";
import {
  type AgentCatchUp,
  type AgentCatchUpEvent,
  FORK_AGENT_CATCH_UP_WS_METHODS,
} from "@t3tools/contracts/fork/agentCatchUp";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, stubGlobal } from "../../test/render";
import { serveFakeEnvironmentSocket } from "../../test/wireSocket";
import { useComposerDraftStore } from "../composerDraftStore";
import { useAgentReentryPanel } from "./agentReentryPanel";
import { AGENT_ORDER_STORAGE_KEY, SIDEBAR_MODE_STORAGE_KEY } from "./sidebarMode";

const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const at = (time: string) => DateTime.makeUnsafe(`2026-03-17T${time}:00.000Z`);

type Sender = Partial<
  Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId" | "senderThreadId"
  >
>;

interface TurnFixture {
  readonly time: string;
  readonly repliedAt: string;
  readonly prompt: string;
  readonly reply: string;
  readonly sender?: Sender;
  readonly status?: OrchestrationV2Run["status"];
  /** Makes the prompt T3 Code's report that a delegated task ended, as the server records it. */
  readonly delegatedTask?: string;
}

const scheduled = (taskId: string): Sender => ({
  createdBy: "agent",
  creationSource: "server",
  scheduledTaskId: ScheduledTaskId.make(taskId),
});

const itemBase = (threadId: ThreadId, runId: RunId, id: string, time: string) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: null,
  startedAt: at(time),
  completedAt: at(time),
  updatedAt: at(time),
});

function threadFixture(input: {
  readonly id: string;
  readonly title: string;
  readonly turns: ReadonlyArray<TurnFixture>;
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
  readonly requests?: ReadonlyArray<
    (runId: RunId) => {
      readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number];
      readonly item: OrchestrationV2TurnItem;
    }
  >;
}) {
  const threadId = ThreadId.make(input.id);
  const runs: OrchestrationV2Run[] = [];
  const messages: OrchestrationV2ConversationMessage[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  input.turns.forEach((turn, index) => {
    const runId = RunId.make(`${input.id}-run-${index + 1}`);
    const promptId = MessageId.make(`${input.id}-prompt-${index + 1}`);
    const replyId = MessageId.make(`${input.id}-reply-${index + 1}`);
    const status = turn.status ?? "completed";
    const sender = {
      createdBy: turn.delegatedTask === undefined ? "user" : "agent",
      creationSource: turn.delegatedTask === undefined ? "web" : "server",
      ...turn.sender,
    } as const;
    const taskIds = [NodeId.make(`${promptId}-task`)];
    runs.push({
      id: runId,
      threadId,
      ordinal: index + 1,
      providerInstanceId: CODEX,
      modelSelection: MODEL,
      providerThreadId: null,
      userMessageId: promptId,
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at(turn.time),
      startedAt: at(turn.time),
      completedAt: status === "completed" ? at(turn.repliedAt) : null,
      checkpointId: null,
      contextHandoffId: null,
    });
    const base = { threadId, runId, nodeId: null, attachments: [], streaming: false };
    messages.push(
      {
        ...base,
        ...sender,
        ...(turn.delegatedTask === undefined
          ? {}
          : { delegatedCompletion: { parentRunId: runId, generation: 1, taskIds } }),
        id: promptId,
        role: "user",
        text: turn.prompt,
        createdAt: at(turn.time),
        updatedAt: at(turn.time),
      },
      {
        ...base,
        createdBy: "agent",
        creationSource: "provider",
        id: replyId,
        role: "assistant",
        text: turn.reply,
        createdAt: at(turn.repliedAt),
        updatedAt: at(turn.repliedAt),
      },
    );
    items.push(
      turn.delegatedTask === undefined
        ? {
            ...itemBase(threadId, runId, `${promptId}-item`, turn.time),
            ...sender,
            type: "user_message",
            messageId: promptId,
            text: turn.prompt,
            attachments: [],
            inputIntent: "turn_start",
          }
        : {
            ...itemBase(threadId, runId, `${promptId}-item`, turn.time),
            type: "notification",
            source: { kind: "delegated_task", taskIds },
            outcome: "completed",
            summary: `Delegated task "${turn.delegatedTask}" finished`,
          },
      {
        ...itemBase(threadId, runId, `${replyId}-item`, turn.repliedAt),
        type: "assistant_message",
        messageId: replyId,
        text: turn.reply,
        streaming: false,
      },
    );
  });
  const latestRun = runs.at(-1)!;
  const requests = (input.requests ?? []).map((make) => make(latestRun.id));
  items.push(...requests.map(({ item }) => item));
  const turnItems = items.map((item, ordinal) => ({ ...item, ordinal }));
  const updatedAt = messages.at(-1)!.updatedAt;
  const shared = {
    id: threadId,
    projectId: PROJECT_ID,
    title: input.title,
    providerInstanceId: CODEX,
    modelSelection: MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: messages[0]!.createdAt,
    updatedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: input.shell?.lastVisitedAt ?? null,
    deletedAt: null,
    ...(input.shell?.pinnedAt === undefined ? {} : { pinnedAt: input.shell.pinnedAt }),
    ...(input.shell?.tags === undefined ? {} : { tags: input.shell.tags }),
  } satisfies Partial<OrchestrationV2ThreadShell>;
  const shell: OrchestrationV2ThreadShell = {
    ...shared,
    latestRunId: latestRun.id,
    latestRunRequestedAt: latestRun.requestedAt,
    latestRunStartedAt: latestRun.startedAt,
    latestRunCompletedAt: latestRun.completedAt,
    activeRunId: null,
    status: latestRun.status,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: latestRun.requestedAt,
    hasActionableProposedPlan: false,
    itemCount: turnItems.length,
    visibleItemCount: turnItems.length,
    ...input.shell,
  };
  const projection: OrchestrationV2ThreadProjection = {
    thread: shared,
    runs,
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: requests.map(({ request }) => request),
    messages,
    plans: [],
    turnItems,
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: turnItems.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    updatedAt,
  };
  return { shell, projection };
}

const RETRY_CATCH_UP = {
  glance: {
    goal: "Get the retry-backoff change through review.",
    progress: "The review agent objects to merging it as it stands. All 412 tests pass.",
    now: "Idle. The merge is paused.",
    next: "Waits for your choice before it touches the branch.",
    needsYou: "Choose how waiting retries survive a deploy.",
  },
  decisions: [
    {
      subject: "Retries lost on deploy",
      question: "Merge the retry-backoff change now, or store the next attempt time first?",
      whyItMatters: "Every deploy drops the retries that are waiting, and the merge is paused.",
      options: [
        "Merge now, and keep losing waiting retries",
        "Store the attempt time first, with a migration",
      ],
      recommendation: "Store the attempt time first.",
      consequence: "The branch stays as it is until you choose.",
      sourceMessageIds: [
        MessageId.make("retry-backoff-pr-reply-2"),
        MessageId.make("retry-backoff-pr-prompt-2"),
      ],
    },
  ],
  fyis: [
    {
      summary: "CI passed on the branch: 412 tests, 0 failures.",
      sourceMessageIds: [MessageId.make("retry-backoff-pr-reply-3")],
    },
  ],
};

/** A brief about the retry-backoff pull request, for whichever thread a test puts it on. */
const catchUpFor = (id: string, overrides: Partial<AgentCatchUp> = {}): AgentCatchUp => ({
  threadId: ThreadId.make(id),
  status: "ready",
  brief: RETRY_CATCH_UP,
  sources: [
    {
      messageId: MessageId.make("retry-backoff-pr-reply-2"),
      role: "assistant",
      sentAt: "2026-03-17T10:24:00.000Z",
      quote: "I have paused the merge",
    },
    {
      messageId: MessageId.make("retry-backoff-pr-prompt-2"),
      role: "user",
      sentAt: "2026-03-17T10:20:00.000Z",
      quote: null,
    },
    {
      messageId: MessageId.make("retry-backoff-pr-reply-3"),
      role: "assistant",
      sentAt: "2026-03-17T11:11:00.000Z",
      quote: "412 tests passed, 0 failed",
    },
  ],
  generatedAt: "2026-03-17T11:40:00.000Z",
  throughMessageId: MessageId.make("retry-backoff-pr-reply-3"),
  throughAt: "2026-03-17T11:11:00.000Z",
  throughRunOrdinal: 3,
  lastHumanMessageId: MessageId.make("retry-backoff-pr-prompt-1"),
  lastHumanAt: "2026-03-17T08:05:00.000Z",
  model: "gpt-6-luna",
  error: null,
  ...overrides,
});

const agentShell = (pinnedAt: string) => ({ pinnedAt: at(pinnedAt), tags: [AGENT_THREAD_TAG] });

const DEPLOY = ThreadId.make("prod-deploy-agent");
const deployRequest = (id: string, kind: "command" | "user_input", time: string) => ({
  id: RuntimeRequestId.make(id),
  nodeId: NodeId.make("prod-deploy-node"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind,
  status: "pending" as const,
  responseCapability: {
    type: "live" as const,
    providerSessionId: ProviderSessionId.make("prod-deploy-session"),
  },
  createdAt: at(time),
  resolvedAt: null,
});

const CANARY_CHECK = "Staging canary check: compare checkout totals and worker health.";

const signIn = {
  kind: "command",
  taskId: "sign-in",
  description: "Sign in to the registry",
  awaited: true,
  needsUserAction: true,
  needsUserActionAt: "2026-03-17T10:05:00.000Z",
} as const;

/** What only the user can finish: how the thread records it, how the shell names it, what shows. */
const PENDING_ACTIONS = {
  "Background work only you can finish": { detail: "Sign in to the registry" },
  "Secret request": {
    detail: "Registry token",
    item: { type: "secret_request", label: "Registry token", reason: "", secretStatus: "pending" },
  },
  "Link request": {
    detail: "To run the load test there",
    item: { type: "link_request", reason: "To run the load test there", linkStatus: "pending" },
  },
} as const;
type PendingAction = keyof typeof PENDING_ACTIONS;

const pendingThreadTitle = (action: PendingAction, beside: "alone" | "question" | "approval") =>
  `${action}, ${beside}`;

/** An agent whose run waits on `action`, by itself or beside an unrelated runtime request. */
function pendingThread(action: PendingAction, beside: "alone" | "question" | "approval") {
  const id = `${action}-${beside}`.toLowerCase().replaceAll(" ", "-");
  const threadId = ThreadId.make(id);
  const recorded = PENDING_ACTIONS[action];
  const card = "item" in recorded ? recorded.item : null;
  const cardId = `${id}-card`;
  const unrelated =
    beside === "alone"
      ? null
      : deployRequest(`${id}-request`, beside === "question" ? "user_input" : "command", "10:01");
  const fixture = threadFixture({
    id,
    title: pendingThreadTitle(action, beside),
    shell: {
      ...agentShell("07:10"),
      ...(card === null ? { pendingBackgroundTasks: [signIn] } : {}),
      // The server names one request here: the runtime one, or else the card.
      pendingRuntimeRequest: unrelated
        ? { id: unrelated.id, kind: unrelated.kind, createdAt: unrelated.createdAt, blocking: true }
        : card
          ? {
              id: RuntimeRequestId.make(cardId),
              kind: "user_input",
              createdAt: at("10:00"),
              blocking: true,
              userOnly: true,
            }
          : null,
    },
    turns: [
      {
        time: "09:00",
        repliedAt: "09:58",
        prompt: "Publish the release.",
        reply: "I need something from you first.",
        status: "waiting",
      },
    ],
  });
  const runId = fixture.projection.runs[0]!.id;
  const waiting = { status: "waiting", completedAt: null } as const;
  return {
    ...fixture,
    projection: {
      ...fixture.projection,
      runtimeRequests: unrelated ? [unrelated] : [],
      turnItems: [
        ...fixture.projection.turnItems,
        ...(card ? [{ ...itemBase(threadId, runId, cardId, "10:00"), ...waiting, ...card }] : []),
      ],
    },
  };
}

const pendingCases = (Object.keys(PENDING_ACTIONS) as PendingAction[]).flatMap((action) =>
  (["alone", "question", "approval"] as const).map((beside) => ({ action, beside })),
);

const threads = [
  threadFixture({
    id: "retry-backoff-pr",
    title: "Retry-backoff PR",
    shell: agentShell("07:01"),
    turns: [
      {
        time: "08:05",
        repliedAt: "08:31",
        prompt: "Take the retry-backoff change through review.",
        reply: "The pull request is open. The review agent has it now.",
      },
      {
        time: "10:20",
        repliedAt: "10:24",
        prompt:
          "I object to merging this as it stands.\n\nOption A: merge now. Every deploy drops the retries that are waiting.\n\nOption B: store the next attempt time first. It needs a migration.",
        reply:
          "I have paused the merge.\n\nWhich one do you want? I will leave the branch as it is until you choose.",
        sender: {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("review-agent"),
        },
      },
      {
        time: "11:10",
        repliedAt: "11:11",
        prompt: "Build status digest: report CI on the retry-backoff branch.",
        reply: "412 tests passed, 0 failed.",
        sender: scheduled("build-status"),
      },
    ],
  }),
  threadFixture({
    id: "pr-482-checkout",
    title: "PR #482 Checkout",
    shell: { ...agentShell("07:02"), lastVisitedAt: at("09:34") },
    turns: [
      {
        time: "08:40",
        repliedAt: "08:52",
        prompt: "Merge PR #482 and start the staging canary at 10%.",
        reply: "PR #482 is merged and the staging canary is at 10%.",
      },
      {
        time: "09:30",
        repliedAt: "09:31",
        prompt: CANARY_CHECK,
        reply:
          "Canary at 10%. Checkout totals match the baseline across 214 orders. Workers are steady at 61% memory.",
        sender: scheduled("staging-canary"),
      },
      {
        time: "09:50",
        repliedAt: "09:51",
        prompt: CANARY_CHECK,
        reply:
          "I paused the rollout and moved the canary back to 0%.\n\nCoupon totals in JPY are off by ¥1 on 3 of 88 orders, and one checkout worker ran out of memory at 09:47.\n\nThe rollout stays paused until someone restarts it.",
        sender: scheduled("staging-canary"),
      },
      {
        time: "09:55",
        repliedAt: "09:56",
        prompt: "Slot cleanup: remove preview slots that are older than 7 days.",
        reply: "Removed 4 preview slots older than 7 days. 11 slots remain.",
        sender: scheduled("slot-cleanup"),
      },
    ],
  }),
  threadFixture({
    id: DEPLOY,
    title: "Prod Deploy Agent",
    shell: {
      ...agentShell("07:03"),
      lastVisitedAt: at("08:10"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("prod-deploy-command"),
        kind: "command",
        createdAt: at("10:42"),
        blocking: true,
      },
    },
    turns: [
      {
        time: "10:30",
        repliedAt: "10:41",
        prompt: "Go ahead with 7.18, one region at a time.",
        reply: "The release is staged. I need your approval and a choice of first region.",
        status: "waiting",
      },
    ],
    requests: [
      (runId) => ({
        request: deployRequest("prod-deploy-command", "command", "10:42"),
        item: {
          ...itemBase(DEPLOY, runId, "prod-deploy-command-item", "10:42"),
          status: "waiting",
          completedAt: null,
          type: "approval_request",
          requestId: RuntimeRequestId.make("prod-deploy-command"),
          requestKind: "command",
          prompt: "deployctl release 7.18 --environment production",
        },
      }),
      (runId) => ({
        request: deployRequest("prod-deploy-region", "user_input", "10:43"),
        item: {
          ...itemBase(DEPLOY, runId, "prod-deploy-region-item", "10:43"),
          status: "waiting",
          completedAt: null,
          type: "user_input_request",
          requestId: RuntimeRequestId.make("prod-deploy-region"),
          questions: [
            {
              id: "region",
              header: "First region",
              question: "Which region should take 7.18 first?",
              options: [{ label: "eu-west", description: "Lowest traffic at this hour" }],
            },
          ],
        },
      }),
    ],
  }),
  threadFixture({
    id: "docs-migration-agent",
    title: "Docs Migration Agent",
    shell: {
      ...agentShell("07:04"),
      goal: { objective: "Move the 64 remaining guides", status: "active" },
    },
    turns: [
      {
        time: "07:30",
        repliedAt: "07:58",
        prompt: "Move the remaining guides to the new docs site.",
        reply: "The first batch of 8 guides is on the new site.",
      },
    ],
  }),
  threadFixture({
    id: "queue-lead",
    title: "Queue Lead",
    shell: { ...agentShell("07:05"), lastVisitedAt: at("10:06") },
    turns: [
      {
        time: "09:00",
        repliedAt: "09:01",
        prompt: "agent-facing report one",
        reply: "The survey is in. I will compare both queues next.",
        delegatedTask: "Survey the queues",
      },
      {
        time: "10:00",
        repliedAt: "10:05",
        prompt: "Which queue do we ship?",
        reply: "We ship the Redis queue. I delegated the load test.",
      },
      {
        time: "10:30",
        repliedAt: "10:31",
        prompt: "agent-facing report two",
        reply: "I reversed that. The Redis queue drops jobs under load, so we ship Postgres.",
        delegatedTask: "Load test Redis",
      },
      {
        time: "10:40",
        repliedAt: "10:41",
        prompt: "agent-facing report three",
        reply: "1. Changelog written\n2. Nothing else changed",
        delegatedTask: "Write the changelog",
      },
    ],
  }),
  threadFixture({
    id: "slow-loader",
    title: "Slow Loader",
    shell: agentShell("07:06"),
    turns: [{ time: "07:00", repliedAt: "07:01", prompt: "Load slowly.", reply: "Loaded." }],
  }),
  threadFixture({
    id: "short-replies",
    title: "Short Replies",
    shell: agentShell("07:07"),
    turns: [
      {
        time: "07:00",
        repliedAt: "07:01",
        prompt: "Close both tickets.",
        reply: "**Done.**\n\n**Done.**",
      },
    ],
  }),
  ...pendingCases.map(({ action, beside }) => pendingThread(action, beside)),
  threadFixture({
    id: "inbox-flaky-test",
    title: "Fix the flaky cart test",
    shell: { lastVisitedAt: at("11:30") },
    turns: [
      {
        time: "11:00",
        repliedAt: "11:20",
        prompt: "The cart test fails about one run in ten.",
        reply: "The test read the cart before its save finished.",
      },
    ],
  }),
];

const project = {
  id: PROJECT_ID,
  title: "storefront",
  workspaceRoot: "/workspace/storefront",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T06:00:00.000Z",
  updatedAt: "2026-03-17T06:00:00.000Z",
};

/** Every load of a whole thread, by thread id, over the socket or HTTP. A shell is not one. */
const loads: string[] = [];
/** Socket loads the app has let go of. */
const released: string[] = [];
/** While set, the socket refuses to load a thread, so the app asks over HTTP. */
let socketRefuses = false;

answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeShell, () =>
  Stream.concat(
    Stream.fromIterable<OrchestrationV2ShellStreamItem>([
      {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [project],
          threads: threads.map(({ shell }) => shell),
          archivedThreads: [],
        },
      },
      { kind: "synchronized" },
    ]),
    Stream.never,
  ),
);
answerRpc(
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ({ threadId }: { readonly threadId: ThreadId }) => {
    if (socketRefuses) return Stream.die(new Error("refused"));
    loads.push(threadId);
    const { projection } = threads.find(({ shell }) => shell.id === threadId)!;
    return Stream.concat(
      Stream.fromIterable<OrchestrationV2ThreadStreamItem>([
        { kind: "snapshot", snapshotSequence: 1, projection },
        { kind: "synchronized" },
      ]),
      Stream.never,
    ).pipe(Stream.ensuring(Effect.sync(() => released.push(threadId))));
  },
);
/** What the server holds, as each new subscription is told. */
let heldCatchUps: ReadonlyArray<AgentCatchUp> = [];
const catchUpFeeds = new Set<Queue.Queue<AgentCatchUpEvent>>();
/** Threads whose catch-up the user asked for. */
const refreshed: string[] = [];
const tellCatchUp = (event: AgentCatchUpEvent) => {
  for (const feed of catchUpFeeds) Queue.offerUnsafe(feed, event);
};
answerRpc(FORK_AGENT_CATCH_UP_WS_METHODS.subscribe, () =>
  Stream.unwrap(
    Effect.gen(function* () {
      const feed = yield* Queue.unbounded<AgentCatchUpEvent>();
      yield* Queue.offer(feed, { type: "snapshot", catchUps: heldCatchUps });
      yield* Effect.acquireRelease(
        Effect.sync(() => catchUpFeeds.add(feed)),
        () => Effect.sync(() => catchUpFeeds.delete(feed)),
      );
      return Stream.fromQueue(feed);
    }),
  ),
);
answerRpc(FORK_AGENT_CATCH_UP_WS_METHODS.refresh, ({ threadId }: { readonly threadId: ThreadId }) =>
  Effect.sync(() => {
    refreshed.push(threadId);
    const writing = { ...catchUpFor(threadId), status: "generating", brief: null } as const;
    tellCatchUp({ type: "updated", catchUp: writing });
    return writing;
  }),
);
serveFakeEnvironmentSocket();
installFakeEnvironment([], { acceptCommands: true });

const THREAD_SNAPSHOT_PATH = /^\/api\/orchestration\/threads\/([^/]+)/u;
const answerFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), location.href);
  const threadId = THREAD_SNAPSHOT_PATH.exec(pathname)?.[1];
  if (threadId !== undefined) loads.push(decodeURIComponent(threadId));
  return answerFetch(input, init);
};

const OVERCLAIMS = /nothing needs|all clear|you saw|success/iu;

const row = (title: string) =>
  page.elementLocator(document.body).getByRole("button", { name: new RegExp(`^${title}, `, "u") });
const inspect = (title: string) =>
  page.getByRole("button", { name: `Inspect re-entry for ${title}` });
const card = page.getByText(/^Status only\./u);
const panel = page.getByTestId("agent-reentry-panel");

interface SidebarOptions {
  readonly mode?: string;
  readonly width?: number;
  readonly height?: number;
  readonly catchUps?: ReadonlyArray<AgentCatchUp>;
}

/** The app at `width`, and the threads it has loaded since, with how often. */
async function openSidebar({
  mode = "agents",
  width = 1280,
  height = 820,
  catchUps = [],
}: SidebarOptions = {}) {
  heldCatchUps = catchUps;
  localStorage.setItem(SIDEBAR_MODE_STORAGE_KEY, JSON.stringify(mode));
  await page.viewport(width, height);
  const before = loads.length;
  const app = await openApp("/");
  return {
    path: () => app.router.history.location.pathname,
    fetches: () => loads.slice(before),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      localStorage.removeItem(SIDEBAR_MODE_STORAGE_KEY);
      localStorage.removeItem(AGENT_ORDER_STORAGE_KEY);
    },
  };
}

async function expand(title: string) {
  await userEvent.hover(row(title));
  await userEvent.click(inspect(title));
  await expect.element(panel.getByText("Latest conversation")).toBeVisible();
}

it("shows an agent's card on hover without loading any thread", async () => {
  await using app = await openSidebar();
  await userEvent.hover(row("PR #482 Checkout"));
  await expect
    .element(page.getByText(/Run ended .*, after the last recorded visit/u))
    .toBeVisible();
  await userEvent.hover(row("Prod Deploy Agent"));
  await expect.element(page.getByText(/Command approval open since/u)).toBeVisible();
  await userEvent.hover(row("Docs Migration Agent"));
  await expect.element(page.getByText("No visit recorded yet")).toBeVisible();
  await expect.element(card).toBeVisible();
  expect(document.body.textContent).not.toMatch(OVERCLAIMS);
  expect(app.fetches()).toEqual([]);
});

it("shows the card on keyboard focus, closes it on Escape, renames and reorders without loading", async () => {
  await using app = await openSidebar();
  row("Retry-backoff PR").element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(card).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(row("PR #482 Checkout")).toHaveFocus();
  await userEvent.keyboard("{F2}");
  await expect.element(page.getByRole("textbox", { name: "Thread title" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  row("PR #482 Checkout").element().focus();
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  await expect.element(page.getByText(/^PR #482 Checkout moved to 3 of /u)).toBeInTheDocument();
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await expect.element(page.getByText(/^PR #482 Checkout moved to 2 of /u)).toBeInTheDocument();
  await userEvent.wheel(row("PR #482 Checkout"), { direction: "down" });
  expect(app.path()).toMatch(/^\/draft\//u);
  expect(app.fetches()).toEqual([]);
});

it("loads nothing for a drag or a menu on an agent row", async () => {
  await using app = await openSidebar();
  await userEvent.dragAndDrop(row("Docs Migration Agent"), row("Retry-backoff PR"));
  await expect.element(page.getByText(/^Docs Migration Agent moved to 1 of /u)).toBeInTheDocument();
  await userEvent.click(row("Prod Deploy Agent"), { button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Rename…" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(app.path()).toMatch(/^\/draft\//u);
  expect(app.fetches()).toEqual([]);
});

it("loads one thread once when its button is pressed, and stays off the thread", async () => {
  await using app = await openSidebar();
  row("PR #482 Checkout").element().focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(inspect("PR #482 Checkout")).toHaveFocus();
  expect(app.fetches()).toEqual([]);
  await userEvent.keyboard("{Enter}");
  await expect.element(panel.getByText(/one checkout worker ran out of memory/u)).toBeVisible();
  await expect.element(panel.getByText(/Removed 4 preview slots/u)).toBeInTheDocument();
  await expect.element(panel.getByText(/^At last recorded visit/u)).toBeInTheDocument();
  await expect
    .element(panel.getByTestId("reentry-visit-anchor").getByText(/Canary at 10%/u))
    .toBeInTheDocument();
  expect(panel.element().textContent).not.toMatch(OVERCLAIMS);
  expect(app.fetches()).toEqual(["pr-482-checkout"]);

  await userEvent.click(panel.getByRole("button", { name: "1 earlier run" }));
  await expect
    .element(panel.getByTestId("reentry-automated-group").getByText(/Canary at 10%/u))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(inspect("PR #482 Checkout")).toHaveFocus();
  expect(app.path()).toMatch(/^\/draft\//u);
  expect(app.fetches()).toEqual(["pr-482-checkout"]);
});

it("shows a tradeoff asked in prose, with no claim that nothing is waiting", async () => {
  await using app = await openSidebar();
  await expand("Retry-backoff PR");
  const conversation = panel.getByTestId("reentry-conversation");
  await expect.element(conversation.getByText(/Option A: merge now/u)).toBeVisible();
  await expect.element(conversation.getByText(/Which one do you want\?/u)).toBeVisible();
  await expect.element(conversation.getByText(/^Another agent thread/u)).toBeVisible();
  expect(panel.getByTestId("reentry-open-requests").elements()).toHaveLength(0);
  expect(panel.element().textContent).not.toMatch(OVERCLAIMS);

  await userEvent.click(panel.getByRole("button", { name: "Open original messages" }));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/retry-backoff-pr$/u));
  await expect.element(panel).not.toBeInTheDocument();
});

it("opens an old automated update at its own message", async () => {
  await using app = await openSidebar({ height: 420 });
  await expand("PR #482 Checkout");
  await userEvent.click(
    panel.getByTestId("reentry-visit-anchor").getByRole("button", { name: "Open original" }),
  );
  await vi.waitFor(() => expect(app.path()).toMatch(/\/pr-482-checkout$/u));
  await expect
    .element(page.getByText(/^Canary at 10%\. Checkout totals match/u))
    .toBeInViewport({ ratio: 1 });
});

it("lists open requests apart from the conversation", async () => {
  await using app = await openSidebar();
  await expand("Prod Deploy Agent");
  const requests = panel.getByTestId("reentry-open-requests");
  await expect.element(requests.getByText(/^deployctl release 7\.18/u)).toBeVisible();
  await expect.element(requests.getByText("Which region should take 7.18 first?")).toBeVisible();
  await expect.element(panel.getByTestId("reentry-conversation")).toBeInTheDocument();
  expect(app.fetches()).toEqual(["prod-deploy-agent"]);
});

it.each(pendingCases)(
  "keeps a pending action in view once the details load: $action, $beside",
  async ({ action, beside }) => {
    await using app = await openSidebar();
    await expand(pendingThreadTitle(action, beside));
    const requests = panel.getByTestId("reentry-open-requests");
    await expect.element(requests.getByText(new RegExp(`^${action}`, "u"))).toBeVisible();
    await expect.element(requests.getByText(PENDING_ACTIONS[action].detail)).toBeVisible();
    if (beside !== "alone") {
      const unrelated = beside === "question" ? /^Question/u : /^Command approval/u;
      await expect.element(requests.getByText(unrelated)).toBeVisible();
    }
    expect(requests.getByRole("listitem").elements()).toHaveLength(beside === "alone" ? 1 : 2);
    expect(app.fetches()).toHaveLength(1);
  },
);

it("offers the thread, not the message, when no words of a reply stand alone", async () => {
  await using app = await openSidebar();
  await expand("Short Replies");
  const conversation = panel.getByTestId("reentry-conversation");
  expect(conversation.getByRole("button", { name: /^Open original/u }).elements()).toHaveLength(0);
  await userEvent.click(conversation.getByRole("button", { name: "Open thread" }));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/short-replies$/u));
  await expect.element(page.getByText("Close both tickets.").first()).toBeVisible();
  expect(page.getByText("The quoted text has changed").elements()).toHaveLength(0);
});

it("keeps the status glyph and the button inside a narrow roster row", async () => {
  await using _app = await openSidebar();
  const target = row("Prod Deploy Agent");
  await userEvent.hover(target);
  await expect.element(inspect("Prod Deploy Agent")).toBeVisible();
  const bounds = target.element().getBoundingClientRect();
  const glyph = target.element().querySelector("[data-agent-activity]")!.getBoundingClientRect();
  const button = inspect("Prod Deploy Agent").element().getBoundingClientRect();
  expect(bounds.width).toBeLessThan(260);
  expect(glyph.width).toBe(16);
  expect(glyph.right).toBeLessThanOrEqual(bounds.right);
  expect(button.right).toBeLessThanOrEqual(glyph.left);
  expect(target.element().scrollWidth).toBe(target.element().clientWidth);
});

it("opens a sheet on a phone, over the roster it came from", async () => {
  await using app = await openSidebar({ width: 390 });
  await userEvent.click(page.getByRole("button", { name: /sidebar/iu }).first());
  await expect.element(row("Docs Migration Agent")).toBeVisible();
  await expand("Docs Migration Agent");
  await expect.element(page.getByRole("dialog", { name: "Docs Migration Agent" })).toBeVisible();
  expect(app.fetches()).toEqual(["docs-migration-agent"]);
  await userEvent.keyboard("{Escape}");
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(row("Docs Migration Agent")).toBeVisible();
});

it("leaves Inbox rows as they were", async () => {
  await using app = await openSidebar({ mode: "inbox" });
  const thread = page.getByRole("button", { name: /^Fix the flaky cart test, /u });
  await expect.element(thread).toBeVisible();
  expect(page.getByRole("button", { name: /^Inspect re-entry/u }).elements()).toHaveLength(0);
  await userEvent.hover(thread);
  // Resting on an Inbox row still loads its thread, and still shows the full details card.
  await vi.waitFor(() => expect(app.fetches()).toEqual(["inbox-flaky-test"]));
  await expect.element(page.getByText("gpt-5.4", { exact: false }).last()).toBeVisible();
  expect(card.elements()).toHaveLength(0);
});

it("keeps a later reversal in view and the wake notices out of the conversation", async () => {
  await using app = await openSidebar();
  await expand("Queue Lead");
  const conversation = panel.getByTestId("reentry-conversation");
  await expect.element(conversation.getByText("Which queue do we ship?")).toBeVisible();
  await expect.element(conversation.getByText(/^We ship the Redis queue/u)).toBeVisible();
  await expect
    .element(conversation.getByText("2 background updates came after this"))
    .toBeVisible();
  const updates = panel.getByTestId("reentry-notice-updates");
  await expect
    .element(updates.getByText('Delegated task "Load test Redis" finished'))
    .toBeInTheDocument();
  await expect.element(updates.getByText(/^I reversed that\./u)).toBeInTheDocument();
  expect(updates.getByText(/^The survey is in/u).elements()).toHaveLength(0);
  await userEvent.click(updates.getByRole("button", { name: "1 before the latest conversation" }));
  await expect.element(updates.getByText(/^The survey is in/u)).toBeVisible();
  expect(panel.element().textContent).not.toContain("agent-facing");

  await userEvent.click(updates.getByRole("button", { name: "Open original" }).first());
  await vi.waitFor(() => expect(app.path()).toMatch(/\/queue-lead$/u));
  // The thread marks the quote only when it finds it, and warns when it does not.
  await vi.waitFor(() =>
    expect(
      document.querySelector<HTMLElement>("[data-citation-highlighted]")?.textContent,
    ).toContain("Nothing else changed"),
  );
  await expect.element(page.getByText("Nothing else changed")).toBeInViewport({ ratio: 1 });
});

it("shows a ready catch-up on hover beside live requests, without loading any thread", async () => {
  await using app = await openSidebar({
    catchUps: [catchUpFor("retry-backoff-pr"), catchUpFor(DEPLOY)],
  });
  const glance = page.getByTestId("catch-up-glance");
  await userEvent.hover(row("Retry-backoff PR"));
  await expect.element(glance.getByText(/Choose how waiting retries survive/u)).toBeVisible();
  await expect.element(glance.getByText(/^Since your last message, .*objects to/u)).toBeVisible();
  await expect.element(page.getByText(/^Catch-up by gpt-6-luna, through /u)).toBeVisible();
  expect(card.elements()).toHaveLength(0);

  await userEvent.hover(row("Prod Deploy Agent"));
  await expect.element(page.getByText(/^Command approval open since/u)).toBeVisible();
  await expect.element(glance).toBeVisible();
  // The rest of the roster has none, and keeps the card it had.
  await userEvent.hover(row("Docs Migration Agent"));
  await expect.element(card).toBeVisible();
  expect(app.fetches()).toEqual([]);
});

it("keeps requests, decisions, news and original messages apart", async () => {
  await using app = await openSidebar({ catchUps: [catchUpFor(DEPLOY)] });
  await userEvent.hover(row("Prod Deploy Agent"));
  await userEvent.click(inspect("Prod Deploy Agent"));
  const requests = panel.getByTestId("reentry-open-requests");
  await expect.element(requests.getByText(/^deployctl release 7\.18/u)).toBeVisible();
  const headings = panel.getByRole("heading", { level: 3 });
  const titles = () => headings.elements().map((heading) => heading.textContent);
  expect(titles()).toEqual([
    "Open requests",
    expect.stringMatching(/^Catch-up · through /u),
    "Needs your decision",
    "FYI",
  ]);
  const decisions = panel.getByTestId("catch-up-decisions");
  expect(decisions.getByText(/deployctl/u).elements()).toHaveLength(0);
  for (const text of [
    "Retries lost on deploy",
    "Merge the retry-backoff change now, or store the next attempt time first?",
    "Merge now, and keep losing waiting retries",
    "Store the attempt time first.",
    "The branch stays as it is until you choose.",
  ]) {
    await expect.element(decisions.getByText(text)).toBeInTheDocument();
  }
  await expect.element(panel.getByText(/^Since your last message, /u)).toBeInTheDocument();
  expect(panel.element().textContent).not.toMatch(/you (?:read|saw)/iu);

  await userEvent.click(panel.getByRole("button", { name: "Context & original messages" }));
  await expect.element(panel.getByTestId("reentry-conversation")).toBeVisible();
  expect(titles().slice(4)).toEqual(["Latest conversation", expect.any(String)]);
  expect(app.fetches()).toEqual([DEPLOY]);
});

it("does not count a decision that a catch-up found as a request", async () => {
  await using _app = await openSidebar();
  const names = () =>
    [row("Retry-backoff PR"), page.getByRole("button", { name: /^Agents/u })].map((button) =>
      button.element().getAttribute("aria-label"),
    );
  await expect.element(row("Retry-backoff PR")).toBeVisible();
  const before = names();
  tellCatchUp({ type: "updated", catchUp: catchUpFor("retry-backoff-pr") });
  await userEvent.hover(row("Retry-backoff PR"));
  await expect.element(page.getByTestId("catch-up-glance")).toBeVisible();
  expect(names()).toEqual(before);
});

it("opens a decision at the message that asked, and the thread at its composer", async () => {
  await using app = await openSidebar({ catchUps: [catchUpFor("retry-backoff-pr")] });
  const inspectRetry = async () => {
    await userEvent.hover(row("Retry-backoff PR"));
    await userEvent.click(inspect("Retry-backoff PR"));
  };
  await inspectRetry();
  const decisions = panel.getByTestId("catch-up-decisions");
  // The other source is no reply, so no link can land on it.
  expect(decisions.getByRole("button", { name: /^View source/u }).elements()).toHaveLength(1);
  await userEvent.click(decisions.getByRole("button", { name: /^View source/u }));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/retry-backoff-pr$/u));
  await vi.waitFor(() =>
    expect(
      document.querySelector<HTMLElement>("[data-citation-highlighted]")?.textContent,
    ).toContain("I have paused the merge"),
  );

  await userEvent.click(row("Short Replies"));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/short-replies$/u));
  await inspectRetry();
  await userEvent.click(panel.getByRole("button", { name: "Open thread" }).last());
  await vi.waitFor(() => expect(app.path()).toMatch(/\/retry-backoff-pr$/u));
  await expect.element(panel).not.toBeInTheDocument();
  await composerFocused();
  // The thread is on screen now, so opening it again changes no route.
  await inspectRetry();
  await userEvent.click(panel.getByRole("button", { name: "Open thread" }).last());
  await expect.element(panel).not.toBeInTheDocument();
  await composerFocused();
});

/** The agent's unsent message, as a visit to its thread would show it. */
const draftOf = (id: string) =>
  useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id)))?.prompt ?? "";
const setDraft = (id: string, prompt: string) =>
  useComposerDraftStore
    .getState()
    .setPrompt(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id)), prompt);
const sentMessages = () => dispatchedCommands().filter(({ type }) => type === "message.dispatch");

const composerFocused = () =>
  vi.waitFor(() =>
    expect(document.activeElement?.closest('[data-workspace-area="composer"]')).not.toBeNull(),
  );

/** Drags the mouse over `words` where they are on screen, as a person does to copy them. */
async function dragOver(within: Locator, words: string) {
  const walker = document.createTreeWalker(within.element(), NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && !node.textContent!.includes(words)) node = walker.nextNode();
  if (!node) throw new Error(`"${words}" is not on screen`);
  const range = document.createRange();
  range.setStart(node, node.textContent!.indexOf(words));
  range.setEnd(node, node.textContent!.indexOf(words) + words.length);
  // The panel grows into place as it opens.
  let box = "";
  await vi.waitFor(() => {
    const before = box;
    box = JSON.stringify(within.element().getBoundingClientRect());
    expect(box).toBe(before);
  });
  node.parentElement!.scrollIntoView({ block: "center" });
  const lines = [...range.getClientRects()];
  const [first, last] = [lines[0]!, lines.at(-1)!];
  await userEvent.dragAndDrop(
    page.elementLocator(document.body),
    page.elementLocator(document.body),
    {
      sourcePosition: { x: first.left + 1, y: first.top + first.height / 2 },
      targetPosition: { x: last.right - 1, y: last.top + last.height / 2 },
      steps: 6,
    },
  );
  expect(document.getSelection()!.toString()).toBe(words);
}

const NEWER = "Nothing. The review agent withdrew its objection.";
/** A later catch-up of the same agent, which no longer waits for anyone. */
const newerCatchUp = (id: string) =>
  catchUpFor(id, {
    brief: {
      ...RETRY_CATCH_UP,
      glance: { ...RETRY_CATCH_UP.glance, needsYou: NEWER },
      decisions: [],
    },
    generatedAt: "2026-03-17T12:05:00.000Z",
    throughAt: "2026-03-17T12:01:00.000Z",
  });

const cite = page.getByRole("button", { name: "Cite selection in composer" });
const comment = page.getByRole("textbox", { name: "Comment on selected text" });
const openDraft = page.getByRole("button", { name: "Open draft" });

it("keeps the card's words when it opens, whatever arrives, until the newer ones are asked for", async () => {
  const id = "retry-backoff-pr";
  await using app = await openSidebar({ catchUps: [catchUpFor(id)] });
  await userEvent.hover(row("Retry-backoff PR"));
  const glance = page.getByTestId("catch-up-glance");
  await expect.element(glance).toBeVisible();
  const { needsYou, progress } = RETRY_CATCH_UP.glance;

  tellCatchUp({ type: "updated", catchUp: newerCatchUp(id) });
  await expect.element(page.getByText(/A newer one is ready$/u)).toBeVisible();
  await expect.element(glance.getByText(needsYou)).toBeVisible();
  expect(app.fetches()).toEqual([]);

  await userEvent.click(page.getByRole("button", { name: "Keep open to cite" }));
  await expect.element(glance).not.toBeInTheDocument();
  const section = panel.getByTestId("agent-catch-up");
  for (const words of ["Waiting for you", needsYou, progress]) {
    await expect.element(section.getByText(words, { exact: true })).toBeVisible();
  }
  const showNewer = section.getByRole("button", { name: /^Show newer, /u });
  await expect.element(showNewer).toBeVisible();
  expect(section.getByText(NEWER).elements()).toHaveLength(0);
  expect(app.fetches()).toEqual([id]);

  await userEvent.click(showNewer);
  await expect.element(section.getByText(NEWER)).toBeVisible();
  expect(section.getByText(needsYou).elements()).toHaveLength(0);
  await expect.element(showNewer).not.toBeInTheDocument();
});

it("says how much of the thread a catch-up has not read", async () => {
  const id = "retry-backoff-pr";
  await using _app = await openSidebar({ catchUps: [catchUpFor(id, { throughRunOrdinal: 2 })] });
  await userEvent.hover(row("Retry-backoff PR"));
  await userEvent.click(inspect("Retry-backoff PR"));
  await expect.element(panel.getByText(/· 1 newer run since /u)).toBeVisible();
});

it("cites words selected with the mouse into that agent's draft, and sends nothing", async () => {
  const id = "retry-backoff-pr";
  await using app = await openSidebar({ catchUps: [catchUpFor(id)] });
  using _drafts = {
    [Symbol.dispose]: () => useComposerDraftStore.setState({ draftsByThreadKey: {} }),
  };
  // Another agent's thread is on screen, with a message of its own under way.
  await userEvent.click(row("Short Replies"));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/short-replies$/u));
  await act(() => {
    setDraft("short-replies", "For the ticket agent");
    setDraft(id, "Half a thought");
  });
  const sent = sentMessages().length;
  await userEvent.hover(row("Retry-backoff PR"));
  await userEvent.click(page.getByRole("button", { name: "Keep open to cite" }));
  // The card fades over the panel that takes its place.
  await expect.element(page.getByTestId("catch-up-glance")).not.toBeInTheDocument();

  await dragOver(panel, "how waiting retries survive");
  await expect.element(cite).toBeVisible();
  // A catch-up that arrives now changes neither the words nor what is recorded about them.
  tellCatchUp({ type: "updated", catchUp: newerCatchUp(id) });
  await expect.element(panel.getByRole("button", { name: /^Show newer, /u })).toBeVisible();
  expect(document.getSelection()!.toString()).toBe("how waiting retries survive");
  await userEvent.click(cite);
  await expect.element(comment).toHaveFocus();
  tellCatchUp({ type: "removed", threadId: ThreadId.make(id) });
  await userEvent.keyboard("Didn't we settle this?{Enter}");

  await expect
    .element(panel.getByText("Added to Retry-backoff PR’s draft, not sent"))
    .toBeVisible();
  const added = draftOf(id);
  expect(added).toMatch(
    /^Half a thought\n\n> \*\*Generated catch-up by gpt-6-luna\*\* · Waiting for you · written \w+ 17, [^\n]*, through [^\n]*\n> \n> how waiting retries survive\n\nDidn't we settle this\?$/u,
  );
  expect(draftOf("short-replies")).toBe("For the ticket agent");
  expect(app.path()).toMatch(/\/short-replies$/u);

  // The panel stays, so another passage can follow the first.
  await userEvent.click(panel.getByRole("button", { name: "Cite and reply" }));
  await userEvent.keyboard("Store it first.{Enter}");
  await expect.element(openDraft).toHaveFocus();
  expect(draftOf(id)).toMatch(
    new RegExp(
      `${RETRY_CATCH_UP.decisions[0]!.question.replaceAll("?", "\\?")}[^]*\n\nStore it first\\.$`,
      "u",
    ),
  );
  expect(draftOf(id).startsWith(added)).toBe(true);

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.path()).toMatch(/\/retry-backoff-pr$/u));
  await composerFocused();
  const composer = page.elementLocator(
    document.activeElement!.closest('[data-workspace-area="composer"]')!,
  );
  await expect.element(composer.getByText("Half a thought")).toBeVisible();
  await expect.element(composer.getByText("Didn't we settle this?")).toBeVisible();
  expect(composer.element().querySelectorAll("blockquote")).toHaveLength(2);
  expect(sentMessages()).toHaveLength(sent);
  // Showing the draft in the composer must not rewrite it.
  expect(draftOf(id)).toMatch(/\n> \n> how waiting retries survive\n\nDidn't we settle this\?\n/u);
});

it("cites with the keyboard alone, from the row to the draft", async () => {
  const id = "retry-backoff-pr";
  await using app = await openSidebar({ catchUps: [catchUpFor(id)] });
  using _drafts = {
    [Symbol.dispose]: () => useComposerDraftStore.setState({ draftsByThreadKey: {} }),
  };
  const agentRow = row("Retry-backoff PR").element();
  if (!(agentRow instanceof HTMLElement)) throw new Error("The agent has no row");
  await userEvent.keyboard("{Tab}");
  agentRow.focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(inspect("Retry-backoff PR")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(panel).toBeVisible();
  const whole = panel.getByRole("button", { name: "Cite Waiting for you" });
  for (let presses = 0; presses < 6 && document.activeElement !== whole.element(); presses += 1) {
    await userEvent.keyboard("{Tab}");
  }
  await expect.element(whole).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("Not mine to answer.{Enter}");
  await expect.element(openDraft).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.path()).toMatch(/\/retry-backoff-pr$/u));
  await composerFocused();
  expect(draftOf(id)).toContain(`\n> ${RETRY_CATCH_UP.glance.needsYou}\n\nNot mine to answer.`);
});

it("saves a comment under way when the user goes on to cite something else", async () => {
  const id = "retry-backoff-pr";
  await using _app = await openSidebar({ catchUps: [catchUpFor(id)] });
  using _drafts = {
    [Symbol.dispose]: () => useComposerDraftStore.setState({ draftsByThreadKey: {} }),
  };
  await userEvent.hover(row("Retry-backoff PR"));
  await userEvent.click(inspect("Retry-backoff PR"));
  await userEvent.click(panel.getByRole("button", { name: "Cite Goal" }));
  await userEvent.keyboard("Is it still this?");
  // Citing the words the comment is about already goes back to it.
  await userEvent.click(panel.getByRole("button", { name: "Cite Goal" }));
  await expect.element(comment).toHaveFocus();
  await expect.element(comment).toHaveValue("Is it still this?");
  expect(draftOf(id)).toBe("");
  await userEvent.click(panel.getByRole("button", { name: "Cite Next" }));
  await expect.element(comment).toHaveFocus();
  await expect.element(comment).toHaveValue("");
  const { goal } = RETRY_CATCH_UP.glance;
  expect(draftOf(id).endsWith(`\n> ${goal}\n\nIs it still this?`)).toBe(true);
  expect(draftOf(id).split("Is it still this?")).toHaveLength(2);
  // An empty comment is dropped, not saved, when the panel goes.
  await userEvent.click(page.elementLocator(document.body), { position: { x: 1270, y: 400 } });
  await expect.element(panel).not.toBeInTheDocument();
  expect(draftOf(id).endsWith("\n\nIs it still this?")).toBe(true);
});

const keepDraftsApart = (): Disposable => ({
  [Symbol.dispose]: () => useComposerDraftStore.setState({ draftsByThreadKey: {} }),
});

/** Starts a comment on the goal of an agent, with another thread and its message on screen. */
async function commentOnGoal(app: { path: () => string }, words: string) {
  await userEvent.click(row("Short Replies"));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/short-replies$/u));
  await act(() => {
    setDraft("short-replies", "For the ticket agent");
    setDraft("retry-backoff-pr", "Half a thought");
  });
  await userEvent.hover(row("Retry-backoff PR"));
  await userEvent.click(inspect("Retry-backoff PR"));
  await userEvent.click(panel.getByRole("button", { name: "Cite Goal" }));
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard(words);
}

const TAKES_THE_PANEL_AWAY = [
  {
    change: "a search hides the agent",
    go: async () => {
      const search = page.getByRole("combobox", { name: "Search threads" });
      for (let presses = 0; presses < 30 && document.activeElement !== search.element();) {
        await userEvent.keyboard("{Tab}");
        presses += 1;
      }
      await expect.element(search).toHaveFocus();
      await userEvent.keyboard("nobody matches this");
    },
    back: async () => {
      await userEvent.clear(page.getByRole("combobox", { name: "Search threads" }));
    },
  },
  {
    change: "the window narrows to a phone's width",
    go: () => page.viewport(730, 820),
    back: () => page.viewport(1440, 820),
  },
];

it.each(TAKES_THE_PANEL_AWAY)(
  "keeps a comment under way in its agent's draft when $change",
  async ({ go, back }) => {
    const id = "retry-backoff-pr";
    await using app = await openSidebar({ width: 1440, catchUps: [catchUpFor(id)] });
    using _drafts = keepDraftsApart();
    await commentOnGoal(app, "Is it still this?");
    const sent = sentMessages().length;
    await go();
    await expect.element(panel).not.toBeInTheDocument();
    // The panel is gone, so something else has to say where the comment went.
    await expect
      .element(page.getByText("Added to Retry-backoff PR’s draft, not sent"))
      .toBeVisible();
    await back();
    await expect.element(row("Retry-backoff PR")).toBeVisible();
    const kept = draftOf(id);
    expect(kept).toMatch(
      /^Half a thought\n\n> \*\*Generated catch-up by gpt-6-luna\*\* · Goal · written [^\n]*\n> \n> Get the retry-backoff change through review\.\n\nIs it still this\?$/u,
    );
    expect(draftOf("short-replies")).toBe("For the ticket agent");
    expect(app.path()).toMatch(/\/short-replies$/u);

    await userEvent.click(page.getByRole("button", { name: "Open draft" }));
    await vi.waitFor(() => expect(app.path()).toMatch(/\/retry-backoff-pr$/u));
    await composerFocused();
    expect(draftOf(id)).toBe(kept);
    expect(sentMessages()).toHaveLength(sent);
  },
);

it.each(TAKES_THE_PANEL_AWAY)(
  "adds nothing for a comment already saved or discarded when $change",
  async ({ go, back }) => {
    const id = "retry-backoff-pr";
    await using app = await openSidebar({ width: 1440, catchUps: [catchUpFor(id)] });
    using _drafts = keepDraftsApart();
    await commentOnGoal(app, "Is it still this?{Enter}");
    await expect.element(openDraft).toHaveFocus();
    const saved = draftOf(id);
    expect(saved.split("Is it still this?")).toHaveLength(2);
    await userEvent.click(panel.getByRole("button", { name: "Cite Next" }));
    await userEvent.keyboard("Never mind{Escape}");
    await userEvent.click(panel.getByRole("button", { name: "Discard" }));
    await go();
    await expect.element(panel).not.toBeInTheDocument();
    await back();
    await expect.element(row("Retry-backoff PR")).toBeVisible();
    expect(draftOf(id)).toBe(saved);
  },
);

it("shows the whole draft in place while the agent's question holds the message box", async () => {
  await using app = await openSidebar({ catchUps: [catchUpFor(DEPLOY)] });
  using _drafts = keepDraftsApart();
  await act(() => setDraft(DEPLOY, "Half a thought"));
  const commands = dispatchedCommands().length;
  await userEvent.hover(row("Prod Deploy Agent"));
  await userEvent.click(inspect("Prod Deploy Agent"));
  await expect.element(panel.getByText("Which region should take 7.18 first?")).toBeInTheDocument();
  await userEvent.click(panel.getByRole("button", { name: "Cite Goal" }));
  await userEvent.keyboard("Is it still this?{Enter}");
  await expect
    .element(panel.getByText("Added to Prod Deploy Agent’s draft, not sent"))
    .toBeVisible();

  // The thread would show the question and not the draft.
  const before = app.path();
  expect(openDraft.elements()).toHaveLength(0);
  await expect.element(panel.getByRole("button", { name: "Show draft" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const draft = panel.getByRole("region", { name: "Unsent message" });
  for (const words of ["Half a thought", RETRY_CATCH_UP.glance.goal, "Is it still this?"]) {
    await expect.element(draft.getByText(words)).toBeInTheDocument();
  }
  await expect.element(draft.getByText(/^Generated catch-up by gpt-6-luna/u)).toBeInTheDocument();
  await expect.element(panel.getByText(/until you answer/u)).toBeVisible();
  expect(app.path()).toBe(before);
  const saved = draftOf(DEPLOY);
  await userEvent.click(panel.getByRole("button", { name: "Hide draft" }));
  await expect.element(draft).not.toBeInTheDocument();

  // It is there to read again later, and the question still opens as it did.
  await userEvent.keyboard("{Escape}");
  await expect.element(panel).not.toBeInTheDocument();
  await userEvent.hover(row("Prod Deploy Agent"));
  await userEvent.click(inspect("Prod Deploy Agent"));
  await expect.element(panel.getByRole("button", { name: "Show draft" })).toBeVisible();
  await userEvent.click(panel.getByRole("button", { name: "Open thread to answer" }));
  await vi.waitFor(() => expect(app.path()).toMatch(/\/prod-deploy-agent$/u));
  await expect.element(page.getByText("Lowest traffic at this hour").first()).toBeVisible();
  expect(draftOf(DEPLOY)).toBe(saved);
  expect(
    dispatchedCommands()
      .slice(commands)
      .filter(({ type }) => /message|request/u.test(type)),
  ).toEqual([]);
});

it("describes keys that only save, because nothing sends from the comment box", async () => {
  const id = "retry-backoff-pr";
  await using app = await openSidebar({ catchUps: [catchUpFor(id)] });
  using _drafts = keepDraftsApart();
  await commentOnGoal(app, "Is it still this?");
  const sent = sentMessages().length;
  await expect
    .element(comment)
    .toHaveAttribute(
      "aria-description",
      "Enter to save the comment to the draft, which sends nothing. Shift+Enter for a new line.",
    );
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(openDraft).toHaveFocus();
  expect(draftOf(id).endsWith("\n\nIs it still this?")).toBe(true);
  expect(sentMessages()).toHaveLength(sent);
});

it("leaves the draft alone when the citation is cancelled, and asks before it drops a comment", async () => {
  const id = "retry-backoff-pr";
  await using _app = await openSidebar({ catchUps: [catchUpFor(id)] });
  using _drafts = {
    [Symbol.dispose]: () => useComposerDraftStore.setState({ draftsByThreadKey: {} }),
  };
  await act(() => setDraft(id, "Half a thought"));
  await userEvent.hover(row("Retry-backoff PR"));
  await userEvent.click(inspect("Retry-backoff PR"));

  // Escape lets go of the selection first, and closes nothing.
  await dragOver(panel, "The merge is paused.");
  await expect.element(cite).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(cite).not.toBeInTheDocument();
  await expect.element(panel).toBeVisible();

  await userEvent.click(panel.getByRole("button", { name: "Cite and reply" }));
  await userEvent.keyboard("Never mind{Escape}");
  await expect.element(panel.getByText("Discard your comment?")).toBeVisible();
  await userEvent.click(panel.getByRole("button", { name: "Discard" }));
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(panel).toBeVisible();
  expect(draftOf(id)).toBe("Half a thought");

  // Cite's own box saves on a press outside it, and so does this one, in view.
  await userEvent.click(panel.getByRole("button", { name: "Cite and reply" }));
  await userEvent.keyboard("Store it first.");
  await userEvent.click(page.elementLocator(document.body), { position: { x: 1270, y: 400 } });
  await expect
    .element(panel.getByText("Added to Retry-backoff PR’s draft, not sent"))
    .toBeVisible();
  expect(draftOf(id)).toMatch(/^Half a thought\n\n> [^]*\n\nStore it first\.$/u);
});

it("writes a catch-up on request while the messages stay readable", async () => {
  await using _app = await openSidebar();
  const id = "docs-migration-agent";
  await expand("Docs Migration Agent");
  const section = panel.getByTestId("agent-catch-up");
  await expect.element(section.getByText(/^None is written yet/u)).toBeVisible();
  const before = refreshed.length;
  await userEvent.click(section.getByRole("button", { name: "Generate" }));
  await expect.element(section.getByText("Writing", { exact: true })).toBeVisible();
  expect(refreshed.slice(before)).toEqual([id]);
  tellCatchUp({ type: "updated", catchUp: catchUpFor(id) });
  await expect.element(panel.getByTestId("catch-up-decisions")).toBeVisible();
  await expect.element(section.getByRole("button", { name: "Refresh" })).toBeVisible();
  await expect.element(panel.getByTestId("reentry-conversation")).toBeInTheDocument();

  // The user wrote in the thread, here or on another device. The words on screen stay.
  tellCatchUp({ type: "removed", threadId: ThreadId.make(id) });
  await expect.element(section.getByText(/· outdated, through /u)).toBeVisible();
  await expect.element(section.getByText(RETRY_CATCH_UP.glance.goal)).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expand("Docs Migration Agent");
  await expect.element(section.getByText(/^None is written yet/u)).toBeVisible();
  await expect.element(panel.getByText("Latest conversation")).toBeVisible();
});

it("says why there is no catch-up, and keeps an older one it could not update", async () => {
  const failed = { status: "unavailable", error: "Usage limit reached." } as const;
  await using _app = await openSidebar({
    catchUps: [catchUpFor("short-replies", { ...failed, brief: null })],
  });
  await expand("Short Replies");
  const problem = panel.getByRole("alert");
  await expect.element(problem).toHaveTextContent("No catch-up was written: Usage limit reached.");
  await expect.element(panel.getByTestId("reentry-conversation")).toBeVisible();
  tellCatchUp({ type: "updated", catchUp: catchUpFor("short-replies", failed) });
  await expect
    .element(problem)
    .toHaveTextContent("This one could not be updated: Usage limit reached.");
  await expect.element(panel.getByTestId("catch-up-decisions")).toBeInTheDocument();
});

it("lets go of the thread and of the row when the panel closes", async () => {
  await using app = await openSidebar();
  const before = released.length;
  await expand("Docs Migration Agent");
  expect(released.slice(before)).toEqual([]);
  expect(useAgentReentryPanel.getState().target?.button).toBe(
    inspect("Docs Migration Agent").element(),
  );
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(released.slice(before)).toEqual(["docs-migration-agent"]));
  await vi.waitFor(() =>
    expect(useAgentReentryPanel.getState()).toMatchObject({ open: false, target: null }),
  );
  await expect.element(inspect("Docs Migration Agent")).toHaveFocus();

  await expand("Docs Migration Agent");
  await page.getByRole("button", { name: "Inbox" }).click({ force: true });
  await expect.element(panel).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(useAgentReentryPanel.getState()).toMatchObject({ open: false, target: null }),
  );
  await vi.waitFor(() => expect(released.slice(before)).toHaveLength(2));
  expect(app.fetches()).toEqual(["docs-migration-agent", "docs-migration-agent"]);
});

it("closes on an Escape that comes before the panel has the focus", async () => {
  await using app = await openSidebar();
  await userEvent.hover(row("Docs Migration Agent"));
  await expect.element(card).toBeVisible();
  const button = inspect("Docs Migration Agent").element();
  if (!(button instanceof HTMLElement)) throw new Error("The row has no button");
  button.focus();
  // In one task, so neither the card's fade nor the panel's focus gets in between.
  await act(() => button.click());
  button.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  expect(useAgentReentryPanel.getState().open).toBe(false);
  await vi.waitFor(() => expect(useAgentReentryPanel.getState().target).toBeNull());
  expect(app.fetches().length).toBeLessThanOrEqual(1);
});

it("aborts an HTTP load that is still under way when the panel closes", async () => {
  await using app = await openSidebar();
  socketRefuses = true;
  using _socket = { [Symbol.dispose]: () => void (socketRefuses = false) };
  const signals: AbortSignal[] = [];
  const answer = globalThis.fetch;
  const held: typeof fetch = (input, init) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      location.href,
    );
    const signal = init?.signal;
    if (!THREAD_SNAPSHOT_PATH.test(pathname) || !signal) return answer(input, init);
    signals.push(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  };
  using _fetch = stubGlobal("fetch", held);
  await userEvent.hover(row("Slow Loader"));
  await userEvent.click(inspect("Slow Loader"));
  await expect.element(panel.getByText("Loading recent messages")).toBeVisible();
  await vi.waitFor(() => expect(signals.map(({ aborted }) => aborted)).toEqual([false]));
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(signals.map(({ aborted }) => aborted)).toEqual([true]));
  await expect.element(panel).not.toBeInTheDocument();
  // The next agent loads alone: nothing of the first load outlived its panel.
  socketRefuses = false;
  await expand("Docs Migration Agent");
  expect(signals).toHaveLength(1);
  expect(app.fetches()).toEqual(["docs-migration-agent"]);
});

/**
 * Applies the stylesheet's rules for a finger until disposed. Chromium's own touch emulation
 * outlives the test: turned off, it leaves the page at `pointer: none` until a reload, and later
 * test files share the page.
 */
function fingerStyles(): Disposable {
  const restore: Array<() => void> = [];
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const { mediaText } = rule.media;
        const forFinger = mediaText
          .replaceAll(/\((?:pointer: fine|(?:any-)?hover: hover)\)/gu, "(max-width: 0px)")
          .replaceAll("(pointer: coarse)", "(min-width: 0px)");
        if (forFinger !== mediaText) {
          rule.media.mediaText = forFinger;
          restore.push(() => void (rule.media.mediaText = mediaText));
        }
      }
      if (rule instanceof CSSGroupingRule || rule instanceof CSSStyleRule) visit(rule.cssRules);
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules);
  return {
    [Symbol.dispose]: () => {
      for (const undo of restore) undo();
    },
  };
}

it("gives a finger room on the roster and in the sheet", async () => {
  using _styles = fingerStyles();
  await using _app = await openSidebar({
    width: 390,
    catchUps: [
      catchUpFor("pr-482-checkout", {
        brief: {
          ...RETRY_CATCH_UP,
          fyis: [{ summary: `Moved ${"a/very/long/path/".repeat(12)}`, sourceMessageIds: [] }],
        },
      }),
    ],
  });
  await userEvent.click(page.getByRole("button", { name: /sidebar/iu }).first());
  const button = inspect("PR #482 Checkout");
  await expect.element(button).toBeVisible();
  const size = button.element().getBoundingClientRect();
  expect(size.width).toBeGreaterThanOrEqual(40);
  expect(size.height).toBeGreaterThanOrEqual(36);
  await userEvent.click(button);
  await userEvent.click(panel.getByRole("button", { name: "Context & original messages" }));
  await expect.element(panel.getByText("Latest conversation")).toBeInTheDocument();
  const sheet = panel.element();
  expect(sheet.getBoundingClientRect().width).toBe(390);
  for (const box of [sheet, ...sheet.querySelectorAll<HTMLElement>(".overflow-y-auto")]) {
    expect(box.scrollWidth).toBe(box.clientWidth);
  }
  for (const control of sheet.querySelectorAll("button")) {
    expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(28);
  }
});
