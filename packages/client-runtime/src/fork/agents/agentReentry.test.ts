import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "../../state/models.ts";
import {
  v2Now,
  v2Projection,
  v2MessageRow,
  v2ThreadId,
  v2ThreadShell,
} from "../../state/orchestrationV2TestFixtures.ts";
import { selectAgentExpandedReentry, selectAgentShellQuickView } from "./agentReentry.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-26T${time}:00.000Z`);
const iso = (time: string) => `2026-12-26T${time}:00.000Z`;

const agentShell = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  presentThreadShell(EnvironmentId.make("local"), {
    ...v2ThreadShell,
    pinnedAt: v2Now,
    tags: [AGENT_THREAD_TAG],
    ...overrides,
  });

const endedRun = {
  latestRunId: RunId.make("run-1"),
  latestRunCompletedAt: at("09:51"),
  status: "completed",
} satisfies Partial<OrchestrationV2ThreadShell>;

const pendingRequest = (kind: OrchestrationV2RuntimeRequest["kind"]) => ({
  id: RuntimeRequestId.make(`request-${kind}`),
  kind,
  createdAt: at("10:00"),
});

/** Words that would claim more than the record holds. */
const OVERCLAIMS = /nothing needs|all clear|you saw|you read|success|routine|consequential/iu;

describe("selectAgentShellQuickView", () => {
  it("describes agents only", () => {
    expect(selectAgentShellQuickView(agentShell({ tags: [] }))).toBeNull();
    expect(selectAgentShellQuickView(agentShell({ pinnedAt: null }))).toBeNull();
    expect(selectAgentShellQuickView(agentShell())).not.toBeNull();
  });

  it("says a completed run ended, and that it ended after the last recorded visit", () => {
    const view = selectAgentShellQuickView(agentShell({ ...endedRun, lastVisitedAt: at("09:34") }));
    expect(view?.run).toEqual({
      label: "Run ended",
      endedAt: iso("09:51"),
      endedAfterLastVisit: true,
    });
    expect(view?.lastVisitedAt).toBe(iso("09:34"));
    expect(JSON.stringify(view)).not.toMatch(OVERCLAIMS);
  });

  it("leaves a never-visited agent's visit unknown", () => {
    const view = selectAgentShellQuickView(agentShell(endedRun));
    expect(view?.lastVisitedAt).toBeNull();
    expect(view?.run.endedAfterLastVisit).toBeNull();
    expect(selectAgentShellQuickView(agentShell())?.run.label).toBe("No runs recorded");
  });

  it("reads a run under way from the activity status, with no end time", () => {
    const view = selectAgentShellQuickView(
      agentShell({ ...endedRun, activityRunStatus: "running" }),
    );
    expect(view?.run).toEqual({
      label: "Run in progress",
      endedAt: null,
      endedAfterLastVisit: null,
    });
  });

  it("names an open request without a count", () => {
    const view = selectAgentShellQuickView(
      agentShell({ pendingRuntimeRequest: pendingRequest("command") }),
    );
    expect(view?.openRequest).toEqual({ label: "Command approval", since: iso("10:00") });
    expect(
      selectAgentShellQuickView(agentShell({ pendingRuntimeRequest: pendingRequest("user_input") }))
        ?.openRequest?.label,
    ).toBe("Question");
  });

  it.each(["auth_refresh", "dynamic_tool_call"] as const)("does not present %s", (kind) => {
    const view = selectAgentShellQuickView(
      agentShell({ pendingRuntimeRequest: pendingRequest(kind) }),
    );
    expect(view?.openRequest).toBeNull();
  });

  it("claims nothing about needs when no request is open", () => {
    const view = selectAgentShellQuickView(agentShell(endedRun));
    expect(view?.openRequest).toBeNull();
    expect(JSON.stringify(view)).not.toMatch(OVERCLAIMS);
  });

  it("carries the last error, goal and running work", () => {
    const view = selectAgentShellQuickView(
      agentShell({
        ...endedRun,
        status: "failed",
        lastError: "Connection reset",
        goal: { objective: "Ship it", status: "blocked" },
        runningSubagentCount: 2,
        pendingBackgroundTasks: [
          { kind: "subagent", taskId: "a" },
          { kind: "command", taskId: "b", needsUserAction: true, needsUserActionAt: iso("10:05") },
        ],
      }),
    );
    expect(view).toMatchObject({
      run: { label: "Run failed" },
      problem: { label: "Last recorded error", detail: "Connection reset" },
      goal: { objective: "Ship it", status: "blocked" },
      runningSubagents: 2,
      backgroundTasks: 1,
      openRequest: { label: "Background work only you can finish", since: iso("10:05") },
    });
  });
});

/** Later runs have later ordinals, as on the server. */
const run = (
  id: string,
  userMessageId: string,
  time: string,
  status: OrchestrationV2Run["status"] = "completed",
): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId: v2ThreadId,
  ordinal: Number(time.replace(":", "")),
  providerInstanceId: v2ThreadShell.providerInstanceId,
  modelSelection: v2ThreadShell.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(userMessageId),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: at(time),
  startedAt: at(time),
  completedAt: at(time),
  checkpointId: null,
  contextHandoffId: null,
});

const message = (
  id: string,
  role: "user" | "assistant",
  time: string,
  runId: string | null,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId: v2ThreadId,
  runId: runId === null ? null : RunId.make(runId),
  nodeId: null,
  role,
  text: `text of ${id}`,
  attachments: [],
  streaming: false,
  createdBy: role === "user" ? "user" : "agent",
  creationSource: role === "user" ? "web" : "provider",
  createdAt: at(time),
  updatedAt: at(time),
  ...overrides,
});

const scheduled = (task: string): Partial<OrchestrationV2ConversationMessage> => ({
  scheduledTaskId: ScheduledTaskId.make(task),
  createdBy: "agent",
  creationSource: "server",
});

/** A run of `task` with its trigger and, unless told otherwise, its reply. */
function scheduledRun(
  task: string,
  index: number,
  time: string,
  options: { readonly reply?: false; readonly status?: OrchestrationV2Run["status"] } = {},
) {
  const id = `${task}-${index}`;
  return {
    run: run(id, `${id}-trigger`, time, options.status),
    messages: [
      message(`${id}-trigger`, "user", time, id, scheduled(task)),
      ...(options.reply === false ? [] : [message(`${id}-reply`, "assistant", time, id)]),
    ],
  };
}

function reentry(
  overrides: Partial<OrchestrationV2ThreadProjection>,
  lastVisitedAt: string | null = null,
) {
  return selectAgentExpandedReentry({
    projection: { ...v2Projection, ...overrides },
    lastVisitedAt,
  });
}

const runtimeRequest = (
  id: string,
  kind: OrchestrationV2RuntimeRequest["kind"],
  status: OrchestrationV2RuntimeRequest["status"] = "pending",
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make(id),
  nodeId: NodeId.make("node"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind,
  status,
  responseCapability: { type: "not_resumable", reason: "test" },
  createdAt: at("10:00"),
  resolvedAt: null,
});

const itemBase = (id: string) => {
  const { item } = v2MessageRow(id, 0);
  return {
    id: item.id,
    threadId: item.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running" as const,
    title: null,
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
  };
};

describe("formal requests", () => {
  it("lists open requests with their recorded text, apart from the conversation", () => {
    const question: OrchestrationV2TurnItem = {
      ...itemBase("question-item"),
      type: "user_input_request",
      requestId: RuntimeRequestId.make("question"),
      questions: [{ id: "q", header: "Region", question: "Which region first?", options: [] }],
    };
    const approval: OrchestrationV2TurnItem = {
      ...itemBase("approval-item"),
      type: "approval_request",
      requestId: RuntimeRequestId.make("approval"),
      requestKind: "command",
      prompt: "deploy --prod",
    };
    const view = reentry({
      runtimeRequests: [
        runtimeRequest("approval", "command"),
        runtimeRequest("question", "user_input"),
        runtimeRequest("answered", "command", "resolved"),
        runtimeRequest("auth", "auth_refresh"),
        runtimeRequest("tool", "dynamic_tool_call"),
      ],
      turnItems: [question, approval],
      runs: [run("r1", "m1", "09:00")],
      messages: [message("m1", "user", "09:00", "r1"), message("m2", "assistant", "09:01", "r1")],
    });
    expect(view.formalRequests.map(({ label, details }) => ({ label, details }))).toEqual([
      { label: "Command approval", details: ["deploy --prod"] },
      { label: "Question", details: ["Which region first?"] },
    ]);
    expect(view.requestsWithoutDetails).toBe(0);
    expect(view.latestConversationTurn?.reply?.id).toBe("m2");
  });

  it("says when an open question's text is not loaded instead of dropping it", () => {
    const view = reentry({ runtimeRequests: [runtimeRequest("question", "user_input")] });
    expect(view.formalRequests).toEqual([]);
    expect(view.requestsWithoutDetails).toBe(1);
  });

  it("leaves a tradeoff asked in prose readable when no request is open", () => {
    const view = reentry({
      runs: [run("peer", "m5", "11:00")],
      messages: [
        message("m5", "user", "11:00", "peer", {
          text: "Option A loses waiting retries. Option B needs a migration.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("peer-thread"),
        }),
        message("m6", "assistant", "11:02", "peer", { text: "Pausing until you choose." }),
      ],
    });
    expect(view.formalRequests).toEqual([]);
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { text: expect.stringContaining("Option A"), senderLabel: "Another agent thread" },
      reply: { text: "Pausing until you choose." },
    });
    expect(JSON.stringify(view)).not.toMatch(OVERCLAIMS);
  });
});

describe("latest conversation turn", () => {
  it("stays visible under newer scheduled runs", () => {
    const status = scheduledRun("build", 1, "12:00");
    const view = reentry({
      runs: [run("talk", "m1", "09:00"), status.run],
      messages: [
        message("m1", "user", "09:00", "talk"),
        message("m2", "assistant", "09:05", "talk"),
        ...status.messages,
      ],
    });
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { id: "m1", senderLabel: "Sent from web" },
      reply: { id: "m2" },
      run: { label: "Run ended" },
    });
    expect(view.repliesAfterConversation).toBe(1);
  });

  it("drops rolled back runs and their messages", () => {
    const view = reentry(
      {
        runs: [run("kept", "m1", "09:00"), run("undone", "m3", "10:00", "rolled_back")],
        messages: [
          message("m1", "user", "09:00", "kept"),
          message("m2", "assistant", "09:05", "kept"),
          message("m3", "user", "10:00", null),
          message("m4", "assistant", "10:05", "undone"),
        ],
      },
      iso("11:00"),
    );
    expect(view.latestConversationTurn?.trigger?.id).toBe("m1");
    expect(view.visitAnchor?.message?.id).toBe("m2");
  });

  it("keeps messages that name no run in the conversation", () => {
    const view = reentry({
      messages: [message("m1", "user", "09:00", null), message("m2", "assistant", "09:01", null)],
    });
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { id: "m1" },
      reply: { id: "m2" },
      run: null,
    });
    expect(view.automatedGroups).toEqual([]);
  });

  it("shows a reply whose trigger is not loaded without guessing at the trigger", () => {
    const view = reentry({
      runs: [run("paged", "not-loaded", "09:00")],
      messages: [message("m2", "assistant", "09:01", "paged")],
    });
    expect(view.latestConversationTurn).toMatchObject({ trigger: null, reply: { id: "m2" } });
  });

  it("reads a person steering into a scheduled run as conversation", () => {
    const status = scheduledRun("build", 1, "12:00", { reply: false });
    const view = reentry({
      runs: [status.run],
      messages: [
        ...status.messages,
        message("steer", "user", "12:01", "build-1"),
        message("answer", "assistant", "12:02", "build-1"),
      ],
    });
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { id: "steer" },
      reply: { id: "answer" },
    });
    expect(view.automatedGroups[0]?.newest.reply?.id).toBe("answer");
  });

  it.each<[string, Partial<OrchestrationV2ConversationMessage>, string]>([
    [
      "an MCP or CLI client",
      { createdBy: "agent", creationSource: "mcp" },
      "Unknown sender through MCP or the CLI",
    ],
    [
      "an MCP or CLI client writing as the user",
      { createdBy: "user", creationSource: "mcp" },
      "Unknown sender through MCP or the CLI",
    ],
    ["T3 Code", { createdBy: "system", creationSource: "server" }, "T3 Code"],
    ["the mobile app", { creationSource: "mobile" }, "Sent from mobile"],
    [
      "a linked machine's agent",
      {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("remote"),
          threadId: ThreadId.make("lead"),
          title: "Lead",
        },
      },
      "Agent thread “Lead” on a linked machine",
    ],
  ])("labels a message from %s", (_name, overrides, label) => {
    const view = reentry({
      runs: [run("r1", "m1", "09:00")],
      messages: [message("m1", "user", "09:00", "r1", overrides)],
    });
    expect(view.latestConversationTurn?.trigger?.senderLabel).toBe(label);
  });
});

/** T3 Code's report of ended delegated work: a message only the agent reads, and its timeline row. */
const delegatedCompletion = (id: string): Partial<OrchestrationV2ConversationMessage> => ({
  text: `Delegated task [completed]: result of ${id}`,
  createdBy: "agent",
  creationSource: "server",
  delegatedCompletion: {
    parentRunId: RunId.make("parent"),
    generation: 1,
    taskIds: [NodeId.make(`task-${id}`)],
  },
});

const noticeItem = (
  id: string,
  runId: string,
  time: string,
  status: OrchestrationV2TurnItem["status"] = "completed",
): OrchestrationV2TurnItem => ({
  ...itemBase(id),
  runId: RunId.make(runId),
  status,
  startedAt: at(time),
  type: "notification",
  source: { kind: "delegated_task", taskIds: [NodeId.make(`task-${id}`)] },
  outcome: "completed",
  summary: `Delegated task "${id}" finished`,
});

/** A run T3 Code started to report `id`. */
const wakeRun = (id: string, time: string, repliedAt: string) => ({
  run: run(`run-${id}`, id, time),
  item: noticeItem(id, `run-${id}`, time),
  messages: [
    message(id, "user", time, `run-${id}`, delegatedCompletion(id)),
    message(`${id}-reply`, "assistant", repliedAt, `run-${id}`),
  ],
});

describe("background notices", () => {
  const talk = {
    run: run("talk", "m1", "10:00"),
    messages: [message("m1", "user", "10:00", "talk"), message("m2", "assistant", "10:05", "talk")],
  };

  it("group the wakes after the conversation apart from the ones before it", () => {
    const wakes = [
      wakeRun("survey", "09:00", "09:01"),
      wakeRun("load-test", "10:30", "10:31"),
      wakeRun("changelog", "10:40", "10:41"),
    ];
    const view = reentry({
      runs: [talk.run, ...wakes.map((wake) => wake.run)],
      messages: [...talk.messages, ...wakes.flatMap((wake) => wake.messages)],
      turnItems: wakes.map((wake) => wake.item),
    });
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { id: "m1" },
      reply: { id: "m2" },
      notices: [],
    });
    expect(view.repliesAfterConversation).toBe(2);
    expect(
      view.noticeUpdates.afterConversation.map(({ notices, reply }) => [notices, reply?.id]),
    ).toEqual([
      [['Delegated task "changelog" finished'], "changelog-reply"],
      [['Delegated task "load-test" finished'], "load-test-reply"],
    ]);
    expect(view.noticeUpdates.beforeConversation.map(({ reply }) => reply?.id)).toEqual([
      "survey-reply",
    ]);
    expect(JSON.stringify(view)).not.toContain("Delegated task [completed]");
  });

  it("keep the reply a person got when a notice comes into the same run", () => {
    const view = reentry({
      runs: [talk.run],
      messages: [...talk.messages, message("m3", "assistant", "10:20", "talk")],
      // The server leaves the notice's own message out of an ended run, and keeps its row.
      turnItems: [noticeItem("a", "talk", "10:10"), noticeItem("b", "talk", "10:11")],
    });
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { id: "m1" },
      reply: { id: "m2" },
    });
    expect(view.noticeUpdates.afterConversation).toMatchObject([
      {
        notices: ['Delegated task "a" finished', 'Delegated task "b" finished'],
        reply: { id: "m3" },
      },
    ]);
  });

  it("share a reply with a person who has none yet", () => {
    const view = reentry({
      runs: [talk.run],
      messages: [
        message("m1", "user", "10:00", "talk"),
        message("m3", "assistant", "10:20", "talk"),
      ],
      turnItems: [noticeItem("a", "talk", "10:10")],
    });
    expect(view.latestConversationTurn?.reply?.id).toBe("m3");
    expect(view.repliesAfterConversation).toBe(0);
  });

  it("show a queued notice from its message, and no withdrawn one", () => {
    const view = reentry({
      runs: [run("queued", "wake", "11:00", "queued")],
      messages: [message("wake", "user", "11:00", "queued", delegatedCompletion("wake"))],
      turnItems: [noticeItem("withdrawn", "other", "10:00", "cancelled")],
    });
    expect(view.latestConversationTurn).toBeNull();
    expect(view.noticeUpdates.afterConversation).toMatchObject([
      { notices: ["Delegated work ended"], reply: null, run: { label: "Run is queued" } },
    ]);
  });

  it("leave a server message without a notice in the conversation", () => {
    const view = reentry({
      runs: [run("r1", "m1", "09:00")],
      messages: [
        message("m1", "user", "09:00", "r1", { createdBy: "agent", creationSource: "server" }),
      ],
    });
    expect(view.latestConversationTurn?.trigger?.senderLabel).toBe("T3 Code");
    expect(view.noticeUpdates.afterConversation).toEqual([]);
  });

  it("are bounded, and count the rest", () => {
    const wakes = Array.from({ length: 12 }, (_, index) =>
      wakeRun(`w${index}`, `${index + 10}:00`, `${index + 10}:01`),
    );
    const view = reentry({
      runs: wakes.map((wake) => wake.run),
      messages: wakes.flatMap((wake) => wake.messages),
      turnItems: wakes.map((wake) => wake.item),
    });
    expect(view.noticeUpdates.afterConversation).toHaveLength(10);
    expect(view.noticeUpdates.overflowCount).toBe(2);
  });
});

describe("automated updates", () => {
  it("shows each task's newest reply and folds its earlier runs", () => {
    const runs = [
      scheduledRun("canary", 1, "08:00"),
      scheduledRun("canary", 2, "09:00"),
      scheduledRun("cleanup", 1, "09:30"),
      scheduledRun("canary", 3, "10:00"),
    ];
    const view = reentry({
      runs: runs.map((entry) => entry.run),
      messages: runs.flatMap((entry) => entry.messages),
    });
    expect(view.latestConversationTurn).toBeNull();
    expect(
      view.automatedGroups.map((group) => ({
        task: group.scheduledTaskId,
        newest: group.newest.reply?.id,
        earlier: group.earlierRuns.map((turn) => turn.reply?.id),
      })),
    ).toEqual([
      { task: "canary", newest: "canary-3-reply", earlier: ["canary-2-reply", "canary-1-reply"] },
      { task: "cleanup", newest: "cleanup-1-reply", earlier: [] },
    ]);
  });

  it("keep a reversal when a person asks about it in the same run", () => {
    const status = scheduledRun("canary", 1, "09:00");
    const view = reentry({
      runs: [status.run],
      messages: [
        ...status.messages,
        message("why", "user", "09:10", "canary-1"),
        message("because", "assistant", "09:12", "canary-1"),
      ],
    });
    expect(view.automatedGroups[0]?.newest.reply?.id).toBe("canary-1-reply");
    expect(view.latestConversationTurn).toMatchObject({
      trigger: { id: "why" },
      reply: { id: "because" },
    });
  });

  it("pairs a trigger that names no run through the run it started", () => {
    const view = reentry({
      runs: [run("r1", "trigger", "08:00")],
      messages: [
        message("trigger", "user", "08:00", null, scheduled("canary")),
        message("reply", "assistant", "08:01", "r1"),
      ],
    });
    expect(view.automatedGroups[0]?.newest).toMatchObject({
      trigger: { id: "trigger", senderLabel: "Scheduled task" },
      reply: { id: "reply" },
    });
    expect(view.latestConversationTurn).toBeNull();
  });

  it("keeps the newest reply on top of newer runs that have none, and counts them", () => {
    const runs = [
      scheduledRun("canary", 1, "08:00"),
      scheduledRun("canary", 2, "09:00", { reply: false }),
    ];
    const view = reentry({
      runs: runs.map((entry) => entry.run),
      messages: runs.flatMap((entry) => entry.messages),
    });
    expect(view.automatedGroups[0]).toMatchObject({
      newest: { reply: { id: "canary-1-reply" } },
      newerRunsWithoutReply: 1,
      earlierRuns: [],
    });
  });

  it("lists the three newest tasks and counts the rest", () => {
    const runs = ["a", "b", "c", "d", "e"].map((task, index) =>
      scheduledRun(task, 1, `1${index}:00`),
    );
    const view = reentry({
      runs: runs.map((entry) => entry.run),
      messages: runs.flatMap((entry) => entry.messages),
    });
    expect(view.automatedGroups.map((group) => group.scheduledTaskId)).toEqual(["e", "d", "c"]);
    expect(view.overflowTaskCount).toBe(2);
  });

  it("bounds one task's earlier runs", () => {
    const runs = Array.from({ length: 14 }, (_, index) =>
      scheduledRun("canary", index, `${String(index + 1).padStart(2, "0")}:00`),
    );
    const [group] = reentry({
      runs: runs.map((entry) => entry.run),
      messages: runs.flatMap((entry) => entry.messages),
    }).automatedGroups;
    expect(group?.earlierRuns).toHaveLength(10);
    expect(group?.overflowEarlierRunCount).toBe(3);
  });
});

describe("failed and interrupted runs", () => {
  it("lists the newest ones, whoever started them, and counts the rest", () => {
    const failed = scheduledRun("canary", 1, "08:00", { status: "failed" });
    const view = reentry({
      runs: [
        run("old", "x", "06:00", "failed"),
        failed.run,
        run("stopped", "m1", "09:00", "interrupted"),
        run("fine", "m2", "09:30"),
        run("newest", "y", "10:00", "failed"),
      ],
      messages: [...failed.messages, message("m1", "user", "09:00", "stopped")],
    });
    expect(
      view.flaggedRuns.map((flagged) => [
        flagged.run.runId,
        flagged.run.label,
        flagged.scheduledTaskId,
      ]),
    ).toEqual([
      ["newest", "Run failed", null],
      ["stopped", "Run was interrupted", null],
      ["canary-1", "Run failed", "canary"],
    ]);
    expect(view.overflowFlaggedRunCount).toBe(1);
  });
});

describe("last recorded visit", () => {
  const messages = [
    message("m1", "user", "09:00", null),
    message("m2", "assistant", "09:30", null),
    message("m3", "user", "09:40", null),
  ];

  it("anchors at the newest message up to the visit", () => {
    expect(reentry({ messages }, iso("09:34")).visitAnchor).toMatchObject({
      label: "At last recorded visit",
      visitedAt: iso("09:34"),
      message: { id: "m2" },
    });
  });

  it("has no anchor without a visit, and no message when none is that old", () => {
    expect(reentry({ messages }).visitAnchor).toBeNull();
    expect(reentry({ messages }, iso("08:00")).visitAnchor?.message).toBeNull();
  });
});
