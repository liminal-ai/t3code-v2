import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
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
  clip,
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
    assert.match(prompt, /messages are left out here/u);
    assert.notMatch(prompt, /routine messages are left out/u);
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

  const checks = (count: number, line: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => line(index + 1)).join(" ");
  const MIGRATION_QUESTION = "Do you want an online backfill or a maintenance window?";
  /** A first reply of 1,571 characters with its question in the middle, and what came after it. */
  const migrationThread = () => {
    const turns = [
      turnOf(
        {
          id: "first",
          time: "08:00",
          from: "person",
          text: "Plan a safe migration and check the replicas.",
          replyAt: "08:10",
          reply: `${checks(10, (n) => `Batch ${n} has matching totals, no locks and no discrepancies.`)}\n${MIGRATION_QUESTION}\n${checks(12, (n) => `Replica ${n} has caught up; read traffic is stable and error rates are normal.`)}`,
        },
        1,
      ),
      turnOf(
        {
          id: "next",
          time: "09:00",
          from: "person",
          text: "Separately use staging to validate.",
          replyAt: "09:10",
          reply: "Staging checks are green.",
        },
        2,
      ),
    ];
    return {
      runs: turns.map(({ run }) => run),
      messages: turns.flatMap(({ messages }) => messages),
    };
  };

  it.each([[[]], [[MessageId.make("msg:first-reply")]]])(
    "shortens nothing while there is room, carried or not: %j",
    (carriedMessageIds) => {
      const records = migrationThread();
      const firstReply = records.messages[1]!.text;
      assert.lengthOf(firstReply, 1_571);
      const prompt = promptOf(records, { carriedMessageIds });
      assert.include(prompt, firstReply);
      assert.notInclude(prompt, "characters left out");
      // Nor the messages it starts from, however long they are.
      const long = checks(200, (n) => `Step ${n} is done and its totals match.`);
      const anchored = promptOf({
        ...records,
        messages: records.messages.map((message, index) =>
          index === 1 ? message : { ...message, text: `${long}\n${message.id}` },
        ),
      });
      assert.notInclude(anchored, "characters left out");
      assert.isAtMost(anchored.length, PROMPT_MAX_CHARS);
    },
  );

  it.each([[[]], [[MessageId.make("msg:first-reply")]]])(
    "keeps that question when the thread is far too long, carried or not: %j",
    (carriedMessageIds) => {
      const records = migrationThread();
      const filler = Array.from({ length: 120 }, (_, index) => {
        const time = `10:${String(index % 60).padStart(2, "0")}`;
        return turnOf(
          {
            id: `peer-${index}`,
            time,
            from: "peer",
            text: `Should shard ${index} move? ${"More about the shard. ".repeat(60)}`,
            replyAt: time,
            reply: `Shard ${index} moved. ${"The totals match. ".repeat(60)}`,
          },
          10 + index,
        );
      });
      const prompt = promptOf(
        {
          runs: [...records.runs, ...filler.map(({ run }) => run)],
          messages: [...records.messages, ...filler.flatMap(({ messages }) => messages)],
        },
        { carriedMessageIds },
      );
      assert.isAtMost(prompt.length, PROMPT_MAX_CHARS);
      assert.include(prompt, MIGRATION_QUESTION);
    },
  );

  it("keeps a question inside a long answer to the last message, whole while there is room", () => {
    const records = migrationThread();
    const answer = `${checks(40, (n) => `Shard ${n} is on staging and its totals match.`)}\n${MIGRATION_QUESTION}\n${checks(50, (n) => `Replica ${n} serves staging reads without errors.`)}`;
    assert.isAbove(answer.length, 3_000);
    const messages = records.messages.map((message) =>
      message.id === "msg:next-reply" ? { ...message, text: answer } : message,
    );
    const whole = promptOf({ ...records, messages });
    assert.include(sectionsOf(whole).get(LEFT_OFF)!, answer);

    const later = Array.from({ length: 60 }, (_, index) =>
      turnOf(
        {
          id: `peer-${index}`,
          time: "10:00",
          from: "peer",
          text: `Is shard ${index} done?`,
          replyAt: "10:01",
          reply: `Shard ${index} is done. ${"Its totals match. ".repeat(80)}`,
        },
        10 + index,
      ),
    );
    const tight = promptOf({
      runs: [...records.runs, ...later.map(({ run }) => run)],
      messages: [...messages, ...later.flatMap((turn) => turn.messages)],
    });
    assert.isAtMost(tight.length, PROMPT_MAX_CHARS);
    const leftOff = sectionsOf(tight).get(LEFT_OFF)!;
    assert.include(leftOff, "characters left out");
    assert.include(leftOff, MIGRATION_QUESTION);
  });

  it("lists only the cards that still wait, and leaves a question in prose to the transcript", () => {
    const turn = (spec: Pick<TurnSpec, "id" | "time" | "from" | "replyAt" | "reply" | "status">) =>
      turnOf({ text: "Check staging separately", ...spec }, 1);
    const turns = [
      turn({
        id: "first",
        time: "08:00",
        from: "person",
        replyAt: "08:10",
        reply: "Should checkout use the blue cluster or green cluster?",
      }),
      turn({
        id: "next",
        time: "09:00",
        from: "person",
        replyAt: "09:10",
        reply: "Staging checked",
      }),
      turn({
        id: "open",
        time: "10:00",
        from: "peer",
        replyAt: "10:05",
        reply: "Waiting for access",
        status: "waiting",
      }),
    ];
    const cards = (run: OrchestrationV2Run, time: string, name: string) => {
      const base = {
        threadId: appThread.id,
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "waiting",
        title: null,
        startedAt: at(time),
        completedAt: null,
        updatedAt: at(time),
      } as const;
      return [
        {
          ...base,
          id: TurnItemId.make(`${name}-secret`),
          type: "secret_request",
          label: `${name}-secret`,
          reason: "",
          secretStatus: "pending",
        },
        {
          ...base,
          id: TurnItemId.make(`${name}-link`),
          type: "link_request",
          reason: `${name}-link`,
          linkStatus: "pending",
        },
      ] satisfies OrchestrationV2TurnItem[];
    };
    const requestItems = [
      ...cards(turns[0]!.run, "08:03", "old"),
      ...cards(turns[2]!.run, "10:04", "live"),
    ];
    const runs = turns.map(({ run }) => run);
    const messages = turns.flatMap((each) => each.messages);
    const listed = (records: Records) =>
      sectionsOf(promptOf(records, { requestItems }))
        .get("Requests T3 Code already shows")!
        .replace(/\s*<\/record>\s*$/u, "");
    assert.equal(
      listed({ runs, messages }),
      "- secret to enter: live-secret\n- machine to link: live-link",
    );
    assert.include(
      promptOf({ runs, messages }, { requestItems }),
      "Should checkout use the blue cluster or green cluster?",
    );

    // A run that T3 Code started to compact an idle session moves past no card.
    const compaction = turnOf(
      {
        id: "compact",
        time: "11:00",
        from: "unknown",
        text: "/compact",
        replyAt: "11:01",
        reply: "",
      },
      4,
    );
    const [trigger] = compaction.messages;
    const idle = { ...trigger!, idleCompaction: "beforeCacheExpires" as const };
    assert.equal(
      listed({ runs: [...runs, compaction.run], messages: [...messages, idle] }),
      listed({ runs, messages }),
    );
    // The same run on somebody's request does.
    assert.equal(
      listed({ runs: [...runs, compaction.run], messages: [...messages, trigger!] }),
      "- secret to enter: live-secret",
    );
  });

  it("claims nothing about a reader who never wrote in the thread", () => {
    const { runs, messages } = ordersThread("early");
    const prompt = promptOf({
      runs,
      messages: messages.filter((message) => !isHumanMessage(message)),
    });
    const sections = sectionsOf(prompt);
    assert.match(sections.get(LEFT_OFF)!, /no recorded message from the person/u);
    assert.include(sections.get(SINCE)!, "[m:msg:sunset-reply]");
    assert.notMatch(prompt, /new to them|never wrote/u);
  });

  it("never cuts an emoji in half, or shows more than it may", () => {
    const text = `${"🚀".repeat(90)} Which one? ${"🚀".repeat(90)}`;
    for (let max = 60; max < 220; max++) {
      const clipped = clip(text, max);
      assert.isTrue(clipped.isWellFormed());
      assert.isAtMost(clipped.length, max);
      if (max >= 130) assert.include(clipped, "Which one?");
    }
  });
});

/**
 * A day with far more in it than fits: scheduled checks whose every report asks something, before
 * the user's last message and after it.
 */
describe("a decision under many automated reports", () => {
  type Turn = Pick<TurnSpec, "id" | "from" | "text" | "reply">;
  const EXPRESS_QUESTION =
    "For the catalog export, should I book express delivery for $840 or use standard delivery at no charge? Standard misses Friday's print cutoff by two days. I will hold the booking until you tell me.";
  const APPROVED: Turn = {
    id: "approved",
    from: "person",
    text: "Approved. Book express for $840 for the catalog export.",
    reply: "Express delivery is booked. The vendor confirmed Friday.",
  };
  const UNRELATED: Turn = {
    id: "unrelated",
    from: "person",
    text: "Add the new footer to the style guide.",
    reply: "The footer is in the style guide.",
  };
  const asks = (id: string, from: TurnSpec["from"], reply: string): Turn => ({
    id,
    from,
    text: "Vendor quotes arrived.",
    reply,
  });
  const several = (count: number, name: string, turn: (index: number) => Omit<Turn, "id">) =>
    Array.from({ length: count }, (_, index) => ({ id: `${name}-${index}`, ...turn(index) }));
  const reports = (count: number, name: string) =>
    several(count, name, (index) => ({
      from: "schedule",
      text: "Check the catalog.",
      reply: `Which shards ran? Batch ${index} passed. ${"All mirrors matched the manifest. ".repeat(10)}`,
    }));
  const recordsOf = (middle: ReadonlyArray<Turn>): Records => {
    const time = (minute: number) =>
      `${String(6 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
    const turns = [
      { id: "goal", from: "person", text: "Prepare the catalog rollout.", reply: "Started." },
      ...middle,
      { id: "last", from: "person", text: "Please fix the logo.", reply: "I aligned the logo." },
      ...reports(60, "after"),
    ].map((spec, index) =>
      turnOf(
        {
          ...spec,
          from: spec.from as TurnSpec["from"],
          time: time(index * 2),
          replyAt: time(index * 2 + 1),
        },
        index + 1,
      ),
    );
    return { runs: turns.map(({ run }) => run), messages: turns.flatMap((turn) => turn.messages) };
  };
  const earlierOf = (records: Records, carried: ReadonlyArray<string> = []) => {
    const prompt = promptOf(records, {
      carriedMessageIds: carried.map((id) => MessageId.make(id)),
    });
    assert.isAtMost(prompt.length, PROMPT_MAX_CHARS);
    const text = sectionsOf(prompt).get(BEFORE)!;
    // Too much to fit, or the case proves nothing.
    assert.include(text, "messages are left out here");
    return { text, has: (id: string) => text.includes(`[m:msg:${id}]`) };
  };

  it("keeps the user's answer beside the question it settled", () => {
    const day = (turn: Turn) =>
      earlierOf(
        recordsOf([asks("express", "peer", EXPRESS_QUESTION), ...reports(130, "before"), turn]),
        ["msg:express-reply"],
      );
    const answered = day(APPROVED);
    assert.include(answered.text, EXPRESS_QUESTION);
    assert.include(answered.text, APPROVED.text);
    assert.include(answered.text, APPROVED.reply);
    // The same day with a turn about something else leaves it open.
    const open = day(UNRELATED);
    assert.include(open.text, EXPRESS_QUESTION);
    assert.include(open.text, UNRELATED.text);
    assert.notInclude(open.text, "Express delivery is booked");
  });

  /** Work of many kinds from many senders, which no two messages word the same. */
  const work = (index: number): Turn => {
    const pick = <T>(from: readonly [T, ...T[]]) => from[index % from.length]!;
    const topic = pick([
      "inventory",
      "SKU mapping",
      "regional tax",
      "label contrast",
      "alt text",
      "stock feed",
      "paper supply",
      "font licenses",
      "index",
      "barcode scans",
      "image DPI",
      "warehouse log",
    ]);
    const lead = pick([
      "Which files changed? ",
      "The team settled this. ",
      "I recommend keeping the current settings. ",
      "",
    ]);
    const zones = Array.from(
      { length: index % 5 },
      (_, zone) => `Zone ${101 + zone} counts balanced at ${index * 7 + zone}.`,
    );
    return {
      id: `work-${index}`,
      from: pick([
        "schedule",
        "peer",
        "schedule",
        "person",
        "schedule",
        "notice",
        "peer",
        "schedule",
        "schedule",
        "person",
        "notice",
      ]),
      text: `Check ${topic} for batch ${index}.`,
      reply: `${lead}${topic} review ${index} is complete. The new totals match the accounting report. ${zones.join(" ")}`,
    };
  };
  const PRINT_QUESTION =
    "Lee, which Atlas print slot should I book by Thursday noon? Rush costs $840 and delivers Friday. Free economy arrives Monday and misses launch. I am holding the order for your decision.";
  const works = Array.from({ length: 140 }, (_, index) => work(index));
  const vendorMail = (reply: string): Turn => ({
    id: "mail",
    from: "schedule",
    text: "Read the vendor mail.",
    reply,
  });
  const WITHDRAWN =
    "Resolved. Atlas cancelled both slots and withdrew the quote. There is no booking decision left.";

  it("tells an open question to the user from one to somebody else", () => {
    // Nothing carries it, so nothing but its own text says who has to decide.
    const day = (question: string) =>
      earlierOf(recordsOf([asks("print", "schedule", question), ...works])).text;
    assert.include(day(PRINT_QUESTION), PRINT_QUESTION);
    const toMia = PRINT_QUESTION.replace("Lee", "Mia");
    assert.include(day(toMia), toMia);
  });

  it("tells a question the agent withdrew later from one that is still open", () => {
    const day = (reply: string) =>
      earlierOf(
        recordsOf([
          ...works.slice(0, 32),
          asks("print", "schedule", PRINT_QUESTION),
          ...works.slice(32, 86),
          vendorMail(reply),
          ...works.slice(86),
        ]),
        ["msg:print-reply"],
      ).text;
    const withdrawn = day(WITHDRAWN);
    assert.include(withdrawn, PRINT_QUESTION);
    assert.include(withdrawn, WITHDRAWN);
    const open = day("Resolved. The fonts are now embedded in all print files.");
    assert.include(open, PRINT_QUESTION);
    assert.notInclude(open, "withdrew the quote");
  });

  it("starts from the question, also when the decision cites the goal beside it", () => {
    // All the turns of the user but the last came before the question, so none can answer it.
    const day = (before: ReadonlyArray<Turn>, after: ReadonlyArray<Turn>) => {
      const records = recordsOf([...before, asks("print", "schedule", PRINT_QUESTION), ...after]);
      const { text } = earlierOf(records, ["msg:print-reply", "msg:goal"]);
      assert.include(text, PRINT_QUESTION);
      assert.equal(text, earlierOf(records, ["msg:print-reply"]).text);
      return text;
    };
    const checks = reports(12, "later");
    const mail = (reply: string) => day(works, checks.toSpliced(1, 0, vendorMail(reply)));
    assert.include(mail(WITHDRAWN), WITHDRAWN);
    assert.notInclude(mail("Resolved. The fonts are now embedded."), "withdrew the quote");
    const depot =
      "Lee, should the Oslo depot stay open on Sunday? Opening costs $310 in overtime. Closing delays 40 orders to Tuesday. I need your answer by Saturday noon.";
    assert.include(day(works.toSpliced(11, 0, asks("depot", "peer", depot)), checks), depot);
  });

  it("still keeps many of the questions nobody carried and of the later withdrawals", () => {
    const places = Array.from({ length: 35 }, (_, index) => index * 4);
    const daysWith = (text: string, day: (place: number) => ReturnType<typeof earlierOf>) =>
      places.filter((place) => day(place).text.includes(text)).length;
    const counts = {
      scheduled: daysWith(PRINT_QUESTION, (place) =>
        earlierOf(recordsOf(works.toSpliced(place, 0, asks("print", "schedule", PRINT_QUESTION)))),
      ),
      fromPeer: daysWith(PRINT_QUESTION, (place) =>
        earlierOf(recordsOf(works.toSpliced(place, 0, asks("print", "peer", PRINT_QUESTION)))),
      ),
      withdrawn: daysWith(WITHDRAWN, (place) =>
        earlierOf(
          recordsOf([
            asks("print", "schedule", PRINT_QUESTION),
            ...works.toSpliced(place, 0, vendorMail(WITHDRAWN)),
          ]),
          ["msg:print-reply"],
        ),
      ),
    };
    // Without the room kept for the user's turns it is 15, 16 and 15 of 35.
    assert.isAtLeast(counts.scheduled, 14);
    assert.isAtLeast(counts.fromPeer, 14);
    assert.isAtLeast(counts.withdrawn, 11);
  });

  it("keeps an answer that came after a turn about something else, and the newest word on it", () => {
    const changed: Turn = {
      id: "changed",
      from: "person",
      text: "Make that standard after all.",
      reply: "Switched to standard delivery, nothing to pay.",
    };
    const { text } = earlierOf(
      recordsOf([
        asks("express", "peer", EXPRESS_QUESTION),
        UNRELATED,
        ...reports(60, "early"),
        APPROVED,
        ...reports(60, "late"),
        changed,
      ]),
      ["msg:express-reply"],
    );
    for (const { text: said, reply } of [UNRELATED, APPROVED, changed]) {
      assert.include(text, said);
      assert.include(text, reply);
    }
  });

  it("keeps the next turn after each of several questions, among many turns of the user", () => {
    const chat = (name: string) =>
      several(30, name, (index) => ({
        from: "person",
        text: `Rename label ${index}. ${"It reads badly on a phone. ".repeat(12)}`,
        reply: `Label ${index} is renamed. ${"Every page shows the new one. ".repeat(12)}`,
      }));
    const CACHE = "Should the cache last 5 or 15 minutes?";
    const { text, has } = earlierOf(
      recordsOf([
        asks("express", "peer", EXPRESS_QUESTION),
        APPROVED,
        ...chat("first"),
        asks("cache", "schedule", CACHE),
        { id: "cache-answer", from: "person", text: "15.", reply: "Set to 15." },
        ...chat("second"),
        asks("domain", "notice", "Which domain should the catalog use?"),
        ...reports(40, "before"),
        ...chat("third"),
      ]),
      ["msg:express-reply", "msg:cache-reply", "msg:domain-reply"],
    );
    for (const id of ["express-reply", "approved", "approved-reply", "cache-reply"]) {
      assert.isTrue(has(id), id);
    }
    assert.include(text, "\n15.\n");
    assert.include(text, "Set to 15.");
    // Nobody answered this one. Its next turn was about labels.
    assert.include(text, "Which domain should the catalog use?");
    assert.isTrue(has("third-0"));
    // The turns of the user leave room for others.
    assert.match(text, /from a scheduled task|\[m:msg:before-\d+-reply\]/u);
  });

  it("shows both ends of a long answer, and what it asks", () => {
    const detail = "The invoice, the pallet list and the customs form are attached to the order. ";
    const { text } = earlierOf(
      recordsOf([
        asks("express", "peer", EXPRESS_QUESTION),
        ...reports(130, "before"),
        {
          ...APPROVED,
          reply: `Express is booked for $840. ${detail.repeat(40)}Should I insure it for $30? ${detail.repeat(40)}The vendor confirmed Friday.`,
        },
      ]),
      ["msg:express-reply"],
    );
    for (const part of [
      EXPRESS_QUESTION,
      APPROVED.text,
      "Express is booked for $840.",
      "Should I insure it for $30?",
      "The vendor confirmed Friday.",
    ]) {
      assert.include(text, part);
    }
  });

  it("does not take the word of others for the user's", () => {
    const { text, has } = earlierOf(
      recordsOf([
        asks("express", "peer", EXPRESS_QUESTION),
        ...several(130, "claim", (index) => ({
          from: index % 2 === 0 ? "unknown" : "answeredByAgent",
          text: `Approved, go on with ${index}? ${"The other agent said so. ".repeat(10)}`,
          reply: `Noted ${index}. ${"Which one do you mean? ".repeat(10)}`,
        })),
        APPROVED,
      ]),
      ["msg:express-reply"],
    );
    assert.match(text, /\[m:msg:approved\] .* from you, the person\n/u);
    assert.isTrue(has("approved-reply"));
    assert.notMatch(text, /\[m:msg:claim-\d+\] .* from you, the person/u);
  });

  it("finds the reply to the user when a scheduled turn queued up before it", () => {
    const { runs, messages } = recordsOf([
      asks("express", "peer", EXPRESS_QUESTION),
      ...reports(60, "early"),
      { ...APPROVED, reply: "Done, it arrives on Friday." },
      { id: "queued", from: "schedule", text: "Check the catalog.", reply: "All good." },
      ...reports(60, "late"),
    ]);
    const createdAt = messages.find(({ id }) => id === "msg:approved")!.createdAt;
    const { text } = earlierOf(
      {
        runs,
        messages: messages.map((message) =>
          message.id === "msg:queued" ? { ...message, createdAt } : message,
        ),
      },
      ["msg:express-reply"],
    );
    assert.include(text, "Done, it arrives on Friday.");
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

  it.each([
    ["Since your last message, v2 went live.", "V2 went live."],
    ["Since the thread began: PR #929 merged.", "PR #929 merged."],
    ["Nothing changed since your last message.", "Nothing changed since your last message."],
  ])("does not repeat the label above the progress: %s", (progress, shown) => {
    const { glance } = output();
    const { brief } = toCatchUpBrief(output({ glance: { ...glance, progress } }), messages);
    assert.equal(brief.glance.progress, shown);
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
