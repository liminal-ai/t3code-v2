import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { AgentCatchUpOutput } from "@t3tools/provider-core/server/textGeneration";

import {
  appThread,
  at,
  BACKFILL_QUESTION,
  ERROR_CODE_ANSWER,
  ERROR_CODE_QUESTION,
  ordersThread,
  RETURN,
  SENDERS,
  SUNSET_QUESTION,
  turnOf,
  type TurnSpec,
} from "./agentCatchUp.testkit.ts";
import {
  buildAgentCatchUpPrompt,
  clipMiddle,
  isCatchUpAgent,
  isHumanMessage,
  PROMPT_MAX_CHARS,
  readCatchUpThread,
  toCatchUpBrief,
} from "./agentCatchUpPrompt.ts";

type Records = Pick<Parameters<typeof readCatchUpThread>[0], "messages" | "runs">;

const read = (records: Records) =>
  readCatchUpThread({ createdAt: appThread.createdAt, runtimeRequests: [], ...records });

const promptOf = (
  records: Records,
  overrides: Partial<Parameters<typeof buildAgentCatchUpPrompt>[0]> = {},
) =>
  buildAgentCatchUpPrompt({
    now: RETURN,
    shell: { title: appThread.title, status: "completed", pendingBackgroundTasks: [], goal: null },
    thread: read(records),
    runtimeRequests: [],
    requestItems: [],
    carriedMessageIds: [],
    ...overrides,
  });

/** The record's sections by their headings, without the instructions above them. */
const sectionsOf = (prompt: string) => {
  const record = prompt.slice(prompt.indexOf("\n<record>\n"));
  return new Map(
    record
      .split(/\n## /u)
      .slice(1)
      .map((section) => {
        const end = section.indexOf("\n");
        return [section.slice(0, end), section.slice(end + 1)] as const;
      }),
  );
};

const BEFORE = "Before their last message";
const LEFT_OFF = "Where they left off";
const SINCE = "Since their last message";

describe("the last human exchange", () => {
  it("counts only what the record proves the user wrote", () => {
    const [trigger] = turnOf(
      { id: "x", time: "09:00", from: "person", text: "Hi", replyAt: "09:01", reply: "Hello" },
      1,
    ).messages;
    const from = (sender: keyof typeof SENDERS) =>
      isHumanMessage({ ...trigger!, ...SENDERS[sender] });
    assert.isTrue(from("person"));
    for (const sender of ["schedule", "notice", "peer", "unknown", "answeredByAgent"] as const) {
      assert.isFalse(from(sender), sender);
    }
  });

  it("is the user's newest message and the agent's answer to it", () => {
    const early = read(ordersThread("early"));
    assert.equal(early.lastHuman?.id, "msg:runners");
    assert.equal(early.directReply?.id, "msg:runners-reply");
    const later = read(ordersThread("later"));
    assert.equal(later.lastHuman?.id, "msg:latency");
    assert.deepEqual(later.lastHumanAt, at("12:35"));
  });

  it("is the start of a thread the user never wrote in", () => {
    const { runs, messages } = ordersThread("early");
    const thread = read({ runs, messages: messages.filter((message) => !isHumanMessage(message)) });
    assert.isNull(thread.lastHuman);
    assert.deepEqual(thread.lastHumanAt, appThread.createdAt);
  });

  it("leaves out rewound turns", () => {
    const { runs, messages } = ordersThread("later");
    const thread = read({
      messages,
      runs: runs.map((run) =>
        run.id === RunId.make("run:latency") ? { ...run, status: "rolled_back" as const } : run,
      ),
    });
    assert.equal(thread.lastHuman?.id, "msg:runners");
    assert.isFalse(thread.messages.some(({ id }) => id.startsWith("msg:latency")));
  });
});

describe("the prompt", () => {
  it("holds every question and the later answer, whole and with their ids", () => {
    const sections = sectionsOf(promptOf(ordersThread("early")));
    const since = sections.get(SINCE)!;
    for (const [id, text] of [
      ["msg:backfill-reply", BACKFILL_QUESTION],
      ["msg:error-codes-reply", ERROR_CODE_QUESTION],
      ["msg:error-codes-settled-reply", ERROR_CODE_ANSWER],
    ] as const) {
      const start = since.indexOf(`[m:${id}]`);
      assert.isAtLeast(start, 0, id);
      assert.isTrue(since.slice(since.indexOf("\n", start) + 1).startsWith(text), id);
    }
    // Asked before the user's last message, which did not answer it.
    assert.include(sections.get(BEFORE)!, "[m:msg:sunset-reply]");
    assert.include(sections.get(BEFORE)!, SUNSET_QUESTION);
    assert.include(sections.get("How it started")!, "Take the Orders API from v1 to v2");
  });

  it("names each sender only as far as the record does", () => {
    const prompt = promptOf(ordersThread("early"));
    const header = (id: string) => prompt.split("\n").find((line) => line.startsWith(`[m:${id}]`));
    assert.match(header("msg:billing")!, /from another agent's thread$/u);
    assert.match(header("msg:digest-1")!, /from a scheduled task$/u);
    assert.match(header("msg:client")!, /from a T3 Code notice, no person$/u);
    assert.match(
      header("msg:error-codes-settled")!,
      /from unknown sender through MCP or the CLI$/u,
    );
    assert.match(header("msg:runners")!, /from you, the person, THEIR LAST MESSAGE$/u);
    assert.match(header("msg:backfill-reply")!, /\(3h 5m ago\) from the agent$/u);
  });

  it("moves with the last human exchange, and keeps what is still open", () => {
    const early = sectionsOf(promptOf(ordersThread("early")));
    const later = sectionsOf(promptOf(ordersThread("later")));
    assert.include(early.get(LEFT_OFF)!, "bump the CI runners");
    assert.include(later.get(LEFT_OFF)!, "What is the p99");
    assert.include(later.get(LEFT_OFF)!, "41 ms at 2,400 requests per second");

    // The backfill question is news to someone who left at 08:10, and older context at 12:35.
    assert.include(early.get(SINCE)!, BACKFILL_QUESTION);
    assert.notInclude(later.get(SINCE)!, "[m:msg:backfill-reply]");
    assert.include(later.get(BEFORE)!, BACKFILL_QUESTION);
    assert.include(later.get(BEFORE)!, SUNSET_QUESTION);
    // Its answer came after both.
    for (const sections of [early, later]) assert.include(sections.get(SINCE)!, ERROR_CODE_ANSWER);
  });

  it("shows tracked requests, marked work and the goal apart from the conversation", () => {
    const { runs, messages } = ordersThread("early");
    const sections = sectionsOf(
      promptOf(
        { runs, messages },
        {
          shell: {
            title: appThread.title,
            status: "waiting",
            goal: { objective: "Ship 4.2", status: "active" },
            runningSubagentCount: 2,
            pendingBackgroundTasks: [
              { kind: "command", taskId: "t", description: "npm login", needsUserAction: true },
            ],
          },
        },
      ),
    );
    assert.include(sections.get("The thread")!, "Goal set for the agent (active): Ship 4.2");
    assert.include(sections.get("Right now")!, "Subagents running: 2");
    assert.include(sections.get("Right now")!, "npm login (only the person can finish it");
    assert.include(sections.get("Requests T3 Code already shows")!, "(none)");
  });

  it.each([
    ["completed", {}, true],
    ["failed", {}, true],
    ["running", {}, false],
    ["completed", { activityRunStatus: "running" }, false],
    ["completed", { runningSubagentCount: 1 }, false],
    ["completed", { pendingBackgroundTasks: [{ kind: "monitor", taskId: "t" }] }, false],
  ] as const)("says that nothing is running only then: %s, %j", (status, work, idle) => {
    const prompt = promptOf(ordersThread("later"), {
      shell: { title: appThread.title, status, goal: null, pendingBackgroundTasks: [], ...work },
    });
    assert.equal(sectionsOf(prompt).get("Right now")!.includes("The agent is idle."), idle);
    // The agent's last message still talks of work it has only planned.
    assert.include(prompt, "I am writing the 4.2 release notes next.");
  });

  it("stays in bounds on a long thread by shortening routine turns across all of it", () => {
    const filler = "Checked the queue, the workers and the dashboards. ".repeat(60);
    const routine = Array.from({ length: 240 }, (_, index): TurnSpec => {
      const minute = 8 * 60 + 20 + index;
      const time = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
      return {
        id: `routine-${index}`,
        time,
        from: "schedule",
        text: "Check the queue.",
        replyAt: time,
        reply: `Round ${index}. ${filler}`,
      };
    });
    const orders = ordersThread("early");
    const turns = routine.map((spec, index) => turnOf(spec, 100 + index));
    const prompt = promptOf({
      runs: [...orders.runs, ...turns.map(({ run }) => run)],
      messages: [...orders.messages, ...turns.flatMap(({ messages }) => messages)],
    });
    assert.isAtMost(prompt.length, PROMPT_MAX_CHARS);
    // The questions sit near the start of the absence and before it.
    for (const id of ["backfill", "sunset", "error-codes", "error-codes-settled"]) {
      assert.include(prompt, `[m:msg:${id}-reply]`);
    }
    assert.include(prompt, "No downtime, about 9 days");
    assert.include(prompt, "Option B, 30 September");
    assert.match(prompt, /routine messages are left out here/u);
  });

  it("keeps a carried question when the thread before the last message is long", () => {
    const chatter = Array.from({ length: 200 }, (_, index) => {
      const minute = 60 + index;
      const time = `0${6 + Math.floor(minute / 60) - 1}:${String(minute % 60).padStart(2, "0")}`;
      return turnOf(
        {
          id: `chat-${index}`,
          time,
          from: "peer",
          text: `Question ${index}? ${"detail ".repeat(80)}`,
          replyAt: time,
          reply: `Answer ${index}. ${"detail ".repeat(80)}`,
        },
        100 + index,
      );
    });
    const orders = ordersThread("later");
    const prompt = promptOf(
      {
        runs: [...orders.runs, ...chatter.map(({ run }) => run)],
        messages: [...orders.messages, ...chatter.flatMap(({ messages }) => messages)],
      },
      { carriedMessageIds: [MessageId.make("msg:sunset-reply")] },
    );
    assert.isAtMost(prompt.length, PROMPT_MAX_CHARS);
    assert.include(prompt, "[m:msg:sunset-reply]");
    assert.include(prompt, "I recommend B.");
  });

  it("never cuts an emoji in half", () => {
    for (let max = 60; max < 90; max++) {
      assert.isTrue(clipMiddle("🚀".repeat(200), max).isWellFormed());
    }
  });
});

describe("the model's answer", () => {
  const output = (overrides: Partial<AgentCatchUpOutput> = {}): AgentCatchUpOutput => ({
    glance: { goal: " Ship v2 ", progress: "p", now: "n", next: "x", needsYou: "Pick one." },
    decisions: [
      {
        subject: "Backfill",
        question: "How do we backfill?",
        whyItMatters: "4.2 waits",
        options: ["Online", " "],
        recommendation: "  ",
        consequence: "It holds the release",
        sourceMessageIds: ["[m:msg:backfill-reply]", "m:msg:nope", "msg:backfill-reply"],
      },
    ],
    fyis: [{ summary: "Errors are strings", sourceMessageIds: ["msg:made-up", "msg:billing"] }],
    ...overrides,
  });
  const { messages } = ordersThread("early");

  it("keeps only citations of messages the thread has", () => {
    const { brief, sources } = toCatchUpBrief(output(), messages);
    assert.deepEqual(brief.decisions[0]?.sourceMessageIds, [MessageId.make("msg:backfill-reply")]);
    assert.deepEqual(brief.fyis[0]?.sourceMessageIds, [MessageId.make("msg:billing")]);
    assert.deepEqual(brief.decisions[0]?.options, ["Online"]);
    assert.isNull(brief.decisions[0]?.recommendation);
    assert.deepEqual(
      sources.map(({ messageId, role, quote }) => [messageId, role, quote !== null]),
      [
        [MessageId.make("msg:backfill-reply"), "assistant", true],
        // A quote link needs a reply of the agent.
        [MessageId.make("msg:billing"), "user", false],
      ],
    );
  });

  it("says the user is needed exactly when a decision is open", () => {
    assert.isNull(toCatchUpBrief(output({ decisions: [] }), messages).brief.glance.needsYou);
    const quiet = output();
    assert.equal(
      toCatchUpBrief({ ...quiet, glance: { ...quiet.glance, needsYou: null } }, messages).brief
        .glance.needsYou,
      "Backfill",
    );
  });
});

describe("the agents that get one", () => {
  it("are pinned, tagged, listed threads", () => {
    assert.isTrue(isCatchUpAgent(appThread));
    for (const other of [
      { pinnedAt: null },
      { tags: [] },
      { archivedAt: RETURN },
      { deletedAt: RETURN },
      { settledOverride: "settled" as const },
      { lineage: { ...appThread.lineage, relationshipToParent: "subagent" as const } },
    ]) {
      assert.isFalse(isCatchUpAgent({ ...appThread, ...other }));
    }
  });
});
