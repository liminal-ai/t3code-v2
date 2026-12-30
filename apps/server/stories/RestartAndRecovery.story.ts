import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  // regression: #63041 the scheduled retry was refused because the dropped turn had ended
  it.effect(
    "starts a continuation again after its provider turn failed with a dropped prompt",
    () => {
      const t1 = Thread.ref("restart-dropped-prompt");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "The provider timed out.",
            class: "transport_error",
            promptDropped: true,
          }),
        ),
        Story.runs(t1, ["cancelled", "failed"]),

        Story.advance("61 seconds"),
        Story.turnStarts(t1),
        Story.runs(t1, ["cancelled", "failed", "running"]),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stops auto-continuing after 3 consecutive process losses even across 22+ minutes",
    () => {
      const t1 = Thread.ref("restart-process-loss-cap");
      return autoContinueStory(
        Story.runningTurn(t1, "long running job"),

        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // The 4th process loss exceeds the continuation cap even outside the 5m loop window.
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled", "cancelled"]),
      );
    },
  );
});

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions idempotently on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      let eventsAfterFirstReconcile = 0;
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          eventsAfterFirstReconcile = events.length;
        }),
        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          assert.equal(events.length, eventsAfterFirstReconcile);
        }),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect("shows a background approval where it was asked and closes it on restart", () => {
    const t1 = Thread.ref("recovery-background-approval");
    return story(
      Story.runningTurn(t1, "clean up in the background"),
      Story.when(Thread.queue(t1, "next")),
      Story.when(Thread.queue(t1, "last")),
      Story.emit(Provider.approvalRequest(t1, { id: "background", background: true })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "next"),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "pending");
        // Clients drop a new item that sorts before the history they loaded, and a queued run's
        // place is still to come.
        const order = p.turnItems.flatMap((item) =>
          item.type === "user_message" || item.type === "approval_request" ? [item.type] : [],
        );
        assert.deepEqual(order, ["user_message", "approval_request", "user_message"]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "last"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const card = p.turnItems.find((item) => item.type === "approval_request");
        assert.equal(p.runtimeRequests[0]?.status, "expired");
        assert.equal(card?.status, "cancelled");
        assert.equal(p.nodes.find((node) => node.id === card?.nodeId)?.status, "cancelled");
      }),
    );
  });

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
    );
  });

  it.effect("settles a native subagent's child thread when its provider process is gone", () => {
    const parent = Thread.ref("recovery-native-subagent-parent");
    const child = Thread.ref("recovery-native-subagent-child");
    return story(
      Story.runningTurn(parent, "audit adapters in background"),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
        }),
      ),
      Story.emit(Provider.turnCompleted(parent, { childTurnsContinue: true })),

      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        const subagent = p.subagents[0];
        assert.isDefined(subagent);
        assert.notEqual(subagent.status, "running");
      }),
      Story.projection(child, (p) => {
        assert.isTrue(p.nodes.every((node) => node.status !== "running"));
        assert.isTrue(p.turnItems.every((item) => item.status !== "running"));
      }),
    );
  });
});

describe("Regressions: Restart Continuation", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-regressions",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
});

describe("Restart while a prompt is being sent", () => {
  const story = Story.make({
    name: "restart-prompt-offer",
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { driver: "codex", scriptEnsureThread: true } },
  });
  const fromAgent = { createdBy: "agent", creationSource: "mcp" } as const;
  const opens = (threadId: ThreadId) => [
    Story.call(Provider.ensureThread, { threadId }),
    Story.succeed(Provider.ensureThread),
  ];
  /** The provider takes the prompt, and the server stops before it stores the provider's turn. */
  const takesPrompt = (threadId: ThreadId, text: string | RegExp) => [
    Story.call(Provider.startTurn, { threadId, text }),
    Story.succeed(Provider.startTurn),
  ];
  const DELIVERY_UNCERTAIN =
    /may or may not have reached the agent[\s\S]*will not send it again[\s\S]*before you retry/;
  const noticesOf = (p: OrchestrationV2ThreadProjection, run: number) =>
    p.turnItems
      .flatMap((item) =>
        item.type === "system_notice" && item.runId === p.runs[run]?.id ? [item.message] : [],
      )
      .join("\n");
  const stops = {
    crash: [Story.reconcile("startup")],
    "planned restart": [
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
    ],
  } as const;

  it.effect.each([
    { from: "user", stop: "crash" },
    { from: "user", stop: "planned restart" },
    { from: "agent", stop: "crash" },
    { from: "agent", stop: "planned restart" },
  ] as const)("does not send the $from's prompt again after a $stop", ({ from, stop }) => {
    const t1 = Thread.ref(`offered-${from}-${stop.replaceAll(" ", "-")}`);
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "deploy it", from === "agent" ? fromAgent : {})),
      opens(t1),
      takesPrompt(t1, /deploy it$/),
      stops[stop],
      Story.runs(t1, ["cancelled"]),
      Story.projection(t1, (p) => {
        assert.match(noticesOf(p, 0), DELIVERY_UNCERTAIN);
      }),
      // The next prompt does not carry it either.
      Story.when(Thread.send(t1, "what is the state?")),
      Story.turnStarts(t1, /^(?![\s\S]*deploy it)[\s\S]*what is the state\?$/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
    );
  });

  it.effect("still sends a prompt the provider was never offered", () => {
    const person = Thread.ref("unoffered-user");
    const agent = Thread.ref("unoffered-agent");
    return story(
      Story.when(Thread.create(person)),
      Story.when(Thread.send(person, "deploy it")),
      opens(person),
      Story.call(Provider.startTurn, { threadId: person }),
      Story.when(Thread.create(agent)),
      Story.when(Thread.send(agent, "review it", fromAgent)),
      opens(agent),
      Story.call(Provider.startTurn, { threadId: agent }),
      Story.reconcile("startup", { abortInFlightCalls: true }),

      Story.turnStarts(agent, /review it$/),
      Story.emit(Provider.turnCompleted(agent)),
      Story.runs(agent, ["completed"]),

      Story.runs(person, ["queued:held"]),
      Story.when(Thread.resumeQueue(person)),
      Story.turnStarts(person, "deploy it"),
      Story.emit(Provider.turnCompleted(person)),
      Story.runs(person, ["completed"]),
    );
  });

  it.effect("sends nothing when the offer comes after shutdown put the run back", () => {
    const lateStory = Story.make({
      name: "restart-late-offer",
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { driver: "codex", sendOutlivesStart: true } },
    });
    const t1 = Thread.ref("late-offer");
    return lateStory(
      Story.runningTurn(t1, "earlier"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "deploy it")),
      Story.call(Story.tag("late", Provider.startTurn), { threadId: t1, text: "deploy it" }),
      Story.reconcile("shutdown"),
      Story.runs(t1, ["completed", "queued:held"]),
      Story.succeed(Story.tag("late", Provider.startTurn)),
      Story.projection(t1, (p) => {
        const attempt = p.attempts.find((row) => row.id === p.runs[1]?.activeAttemptId);
        assert.isNull(attempt?.promptOffer);
      }),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "deploy it"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect("settles only the follow-ups the prompt carried, as they were sent", () => {
    const t1 = Thread.ref("offered-with-follow-ups");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "deploy it")),
      Story.call(Provider.ensureThread, { threadId: t1 }),
      Story.when(Thread.steer(t1, "joined from a person")),
      Story.when(Thread.steer(t1, "joined from an agent", fromAgent)),
      Story.when(Thread.steer(t1, "joined then edited")),
      Story.succeed(Provider.ensureThread),
      Story.call(Provider.startTurn, {
        threadId: t1,
        text: /deploy it[\s\S]*joined from a person[\s\S]*joined from an agent[\s\S]*joined then edited/,
      }),
      Story.when(Thread.steer(t1, "later from a person")),
      Story.when(Thread.steer(t1, "later from an agent", fromAgent)),
      Story.succeed(Provider.startTurn),
      Story.advance("1 second"),
      Story.when(Thread.editQueued(t1, 2, { text: "the edited version" })),

      Story.reconcile("startup"),
      Story.runs(t1, [
        "cancelled",
        "cancelled",
        "cancelled",
        "queued:held",
        "queued:held",
        "queued:held",
      ]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) =>
            item.type === "user_message" && item.inputIntent === "promoted_queued_to_steer"
              ? [[item.text, item.status, item.runId === p.runs[0]?.id]]
              : [],
          ),
          [
            ["joined from a person", "cancelled", true],
            ["joined from an agent", "cancelled", true],
          ],
        );
      }),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "the edited version"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "later from a person"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /later from an agent$/),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("says so when a running turn's replacement may have arrived", () => {
    const t1 = Thread.ref("offered-replacement");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      opens(t1),
      Story.turnStarts(t1, "first"),
      Story.when(Thread.restart(t1, "replacement")),
      Story.turnInterrupts(t1),
      takesPrompt(t1, "replacement"),
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
      Story.projection(t1, (p) => {
        assert.match(noticesOf(p, 0), DELIVERY_UNCERTAIN);
      }),
    );
  });

  describe("a steer the replacement prompt carried", () => {
    const carrying = Story.make({
      name: "restart-carried-steer",
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
    });
    const unread = (t1: ThreadId) => [
      ...Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "unread steer")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
    ];
    const carried = (t1: ThreadId) => [
      ...unread(t1),
      Story.when(Thread.restart(t1, "replacement")),
      ...Story.turnInterrupts(t1),
      ...takesPrompt(t1, /unread steer[\s\S]*replacement/),
    ];
    const steerIs = (t1: ThreadId, status: string) =>
      Story.projection(t1, (p) => {
        const steer = p.turnItems.find(
          (item) => item.type === "user_message" && item.text === "unread steer",
        );
        assert.equal(steer?.status, status);
        if (status === "cancelled") assert.match(noticesOf(p, 0), DELIVERY_UNCERTAIN);
      });

    it.effect("is not sent again when its turn was not stored", () => {
      const t1 = Thread.ref("carried-no-turn");
      return carrying(
        carried(t1),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled"]),
        steerIs(t1, "cancelled"),
      );
    });

    it.effect.each(["crash", "planned restart"] as const)(
      "is not sent again after a %s before its receipt",
      (stop) => {
        const t1 = Thread.ref(`carried-no-receipt-${stop.replaceAll(" ", "-")}`);
        return carrying(
          carried(t1),
          Story.emit(Provider.turnRunning(t1)),
          Story.when(Thread.queue(t1, "later")),
          stops[stop],
          steerIs(t1, "cancelled"),
          // The stored turn still continues. A story's shutdown step prepares no continuation.
          ...(stop === "crash"
            ? [
                ...Story.turnStarts(
                  t1,
                  /^(?![\s\S]*unread steer)[\s\S]*Continue where you left off/,
                ),
                Story.emit(Provider.turnCompleted(t1)),
              ]
            : []),
          Story.when(Thread.resumeQueue(t1)),
          Story.turnStarts(t1, "later"),
          Story.emit(Provider.turnCompleted(t1)),
          Story.when(Thread.send(t1, "new message")),
          Story.turnStarts(t1, "new message"),
          Story.emit(Provider.turnCompleted(t1)),
          Story.projection(t1, (p) => {
            assert.isTrue(p.runs.slice(1).every((run) => run.status === "completed"));
            assert.lengthOf(p.runs, stop === "crash" ? 4 : 3);
          }),
        );
      },
    );

    it.effect("is not sent again by a second interruption", () => {
      const t1 = Thread.ref("carried-twice");
      return carrying(
        carried(t1),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(Thread.restart(t1, "third")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "third"),
        steerIs(t1, "cancelled"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    });

    it.effect("is not sent again when a crash cuts the second interruption", () => {
      const t1 = Thread.ref("carried-second-cut");
      return carrying(
        carried(t1),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(Thread.restart(t1, "third")),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.runs(t1, ["cancelled"]),
        steerIs(t1, "cancelled"),
      );
    });

    it.effect("stays delivered once its receipt arrived", () => {
      const t1 = Thread.ref("carried-confirmed");
      return carrying(
        carried(t1),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.restartPromptRecorded(t1)),
        Story.reconcile("startup"),
        steerIs(t1, "completed"),
        Story.turnStarts(t1, /Continue where you left off/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["cancelled", "completed"]),
      );
    });

    it.effect("is carried again when the provider dropped the prompt", () => {
      const t1 = Thread.ref("carried-dropped");
      return carrying(
        carried(t1),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(Thread.restart(t1, "third")),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),
        Story.turnStarts(t1, /unread steer[\s\S]*third/),
        Story.emit(Provider.restartPromptRecorded(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    });

    // The offer names the version that went out, and an edit makes the queued message another one.
    describe("edited after an earlier prompt carried it", () => {
      const editing = Story.make({
        name: "restart-edited-steer",
        continueThreadsAfterServerUpdate: true,
        providers: {
          codex: { driver: "codex", scriptEnsureThread: true, reportsSteerAcceptance: true },
        },
      });
      const NOT_ORIGINAL = "(?![\\s\\S]*original steer)[\\s\\S]*";
      const edited = (t1: ThreadId) => [
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.ensureThread, { threadId: t1 }),
        Story.when(Thread.steer(t1, "original steer")),
        Story.succeed(Provider.ensureThread),
        ...takesPrompt(t1, /first[\s\S]*original steer/),
        Story.advance("1 second"),
        Story.when(Thread.editQueued(t1, 0, { text: "edited steer" })),
        // Storing the turn steers the edited version into it, under the same message id.
        Story.emit(Provider.turnRunning(t1)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "edited steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.advance("1 second"),
      ];
      const editedIs = (t1: ThreadId, status: string) =>
        Story.projection(t1, (p) => {
          const steers = p.turnItems.flatMap((item) =>
            item.type === "user_message" && item.text.endsWith("steer")
              ? [[item.text, item.status]]
              : [],
          );
          assert.deepEqual(steers, [["edited steer", status]]);
        });
      const interrupted = (t1: ThreadId) => [
        ...edited(t1),
        Story.when(Thread.restart(t1, "second")),
        ...Story.turnInterrupts(t1),
        Story.call(Provider.startTurn, {
          threadId: t1,
          text: new RegExp(`^${NOT_ORIGINAL}edited steer[\\s\\S]*second$`),
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.advance("1 second"),
      ];

      it.effect("goes out once with the next replacement", () => {
        const t1 = Thread.ref("edited-live");
        return editing(
          interrupted(t1),
          Story.emit(Provider.restartPromptRecorded(t1)),
          Story.emit(Provider.turnCompleted(t1)),
          editedIs(t1, "completed"),
          Story.runs(t1, ["completed", "cancelled"]),
        );
      });

      it.effect.each(["crash", "planned restart"] as const)(
        "goes out once after a %s before any prompt carried the edit",
        (stop) => {
          const t1 = Thread.ref(`edited-${stop.replaceAll(" ", "-")}`);
          return editing(
            edited(t1),
            stops[stop],
            ...(stop === "crash"
              ? [
                  ...Story.turnStarts(t1, new RegExp(`^${NOT_ORIGINAL}Continue where you left`)),
                  Story.emit(Provider.turnCompleted(t1)),
                ]
              : []),
            Story.when(Thread.resumeQueue(t1)),
            Story.turnStarts(t1, new RegExp(`^${NOT_ORIGINAL}edited steer$`)),
            Story.emit(Provider.turnCompleted(t1)),
          );
        },
      );

      it.effect("is not sent again once a prompt carried the edit too", () => {
        const t1 = Thread.ref("edited-carried");
        return editing(
          interrupted(t1),
          Story.reconcile("startup"),
          editedIs(t1, "cancelled"),
          Story.turnStarts(t1, /^(?![\s\S]* steer)[\s\S]*Continue where you left off/),
          Story.emit(Provider.turnCompleted(t1)),
        );
      });
    });

    describe("then a command replaces the turn", () => {
      const commandRuns = (t1: ThreadId) => [
        Story.turnStarts(t1, "/review"),
        Story.emit(Provider.turnCompleted(t1)),
      ];

      it.effect("is not sent again when the command ends", () => {
        const t1 = Thread.ref("carried-then-command");
        return carrying(
          carried(t1),
          Story.emit(Provider.turnRunning(t1)),
          Story.when(Thread.restart(t1, "/review")),
          Story.turnInterrupts(t1),
          ...commandRuns(t1),
          steerIs(t1, "cancelled"),
          Story.runs(t1, ["completed"]),
        );
      });

      it.effect("is sent after the command when the provider dropped the prompt", () => {
        const t1 = Thread.ref("dropped-then-command");
        return carrying(
          carried(t1),
          Story.emit(Provider.turnRunning(t1)),
          Story.when(Thread.restart(t1, "/review")),
          Story.call(Provider.interruptTurn, { threadId: t1 }),
          Story.succeed(Provider.interruptTurn),
          Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),
          ...commandRuns(t1),
          Story.turnStarts(t1, /unread steer$/),
          Story.emit(Provider.turnCompleted(t1)),
          Story.runs(t1, ["completed", "completed"]),
        );
      });

      it.effect("is sent after the command when no prompt carried it", () => {
        const t1 = Thread.ref("unread-then-command");
        return carrying(
          unread(t1),
          Story.when(Thread.restart(t1, "/review")),
          Story.turnInterrupts(t1),
          ...commandRuns(t1),
          Story.turnStarts(t1, /unread steer$/),
          Story.emit(Provider.turnCompleted(t1)),
          Story.runs(t1, ["completed", "completed"]),
        );
      });

      it.effect("stays delivered when its receipt arrived", () => {
        const t1 = Thread.ref("confirmed-then-command");
        return carrying(
          carried(t1),
          Story.emit(Provider.turnRunning(t1)),
          Story.emit(Provider.restartPromptRecorded(t1)),
          Story.when(Thread.restart(t1, "/review")),
          Story.turnInterrupts(t1),
          ...commandRuns(t1),
          steerIs(t1, "completed"),
          Story.runs(t1, ["completed"]),
        );
      });
    });

    describe("tells the agent that sent it", () => {
      const sent = (sender: ThreadId, t1: ThreadId) => [
        Story.when(Thread.create(sender)),
        ...Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "unread steer", { ...fromAgent, senderThreadId: sender })),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.restart(t1, "replacement")),
        ...Story.turnInterrupts(t1),
        ...takesPrompt(t1, /unread steer[\s\S]*replacement/),
        Story.emit(Provider.turnRunning(t1)),
      ];
      const NOT_STOPPED =
        /^(?![\s\S]*Stop ended)[\s\S]*may not have been delivered[\s\S]*unread steer/;

      it.effect.each([
        { name: "", later: "completes" },
        { name: ", even in a run stopped later", later: "is stopped" },
      ] as const)("without blaming Stop after a second interruption$name", ({ later }) => {
        const key = later.replaceAll(" ", "-");
        const [sender, t1] = [Thread.ref(`sender-${key}`), Thread.ref(`told-${key}`)];
        return carrying(
          sent(sender, t1),
          Story.when(Thread.restart(t1, "third")),
          Story.turnInterrupts(t1),
          Story.turnStarts(t1, "third"),
          ...(later === "completes"
            ? [Story.emit(Provider.turnCompleted(t1))]
            : [Story.when(Thread.stop(t1)), ...Story.turnInterrupts(t1)]),
          Story.turnStarts(sender, NOT_STOPPED),
        );
      });

      it.effect("that Stop ended the turn when it did", () => {
        const [sender, t1] = [Thread.ref("sender-stop"), Thread.ref("told-stop")];
        return carrying(
          sent(sender, t1),
          Story.when(Thread.stop(t1)),
          Story.turnInterrupts(t1),
          Story.turnStarts(sender, /Stop ended its turn[\s\S]*unread steer/),
        );
      });
    });

    it.effect("is still sent when no prompt carried it", () => {
      const t1 = Thread.ref("never-carried");
      return carrying(
        unread(t1),
        Story.reconcile("startup"),
        Story.turnStarts(t1, /Continue where you left off/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.resumeQueue(t1)),
        Story.turnStarts(t1, /unread steer$/),
        Story.emit(Provider.turnCompleted(t1)),
      );
    });
  });

  it.effect.each([true, false])(
    "a resume cut before its turn is stored says delivery is uncertain only if it sent words (%s)",
    (resumeSendsPrompt) => {
      const resuming = Story.make({
        name: "restart-resume",
        providers: {
          codex: { driver: "codex", supportsResumeTurn: true, resumeSendsPrompt },
        },
      });
      const t1 = Thread.ref(`resume-${resumeSendsPrompt}`);
      return resuming(
        Story.runningTurn(t1, "original"),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.when(Thread.continue(t1)),
        Story.call(Provider.resumeTurn, { threadId: t1 }),
        Story.succeed(Provider.resumeTurn),
        Story.reconcile("startup"),
        Story.runs(t1, ["interrupted", "cancelled"]),
        Story.projection(t1, (p) => {
          assert.equal(DELIVERY_UNCERTAIN.test(noticesOf(p, 1)), resumeSendsPrompt);
        }),
      );
    },
  );

  it.effect("keeps the offer on an attempt that ended", () => {
    const t1 = Thread.ref("offer-kept");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "completes")),
      opens(t1),
      Story.turnStarts(t1, "completes"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "fails")),
      Story.turnStarts(t1, "fails"),
      Story.emit(Provider.turnFailed(t1, { message: "provider failed" })),
      Story.runs(t1, ["completed", "failed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.attempts.map((attempt) => attempt.promptOffer?.messages.map((row) => row.messageId)),
          p.runs.map((run) => [run.userMessageId]),
        );
      }),
    );
  });

  it.effect("tells a waiting parent that the task stopped", () => {
    const parent = Thread.ref("offered-parent");
    const child = Thread.ref("offered-child");
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "coordinate")),
      opens(parent),
      Story.turnStarts(parent, "coordinate"),
      Story.when(Thread.delegate(parent, "child job", { as: child })),
      opens(child),
      takesPrompt(child, /child job/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.reconcile("startup"),
      Story.runs(child, ["cancelled"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.status, "cancelled");
        assert.match(p.subagents[0]?.result ?? "", DELIVERY_UNCERTAIN);
      }),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });
});
