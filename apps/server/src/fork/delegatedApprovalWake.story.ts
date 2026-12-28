import { assert, describe, it } from "@effect/vitest";
import { RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import type { CommandBuilder } from "../../testkit/story/ThreadCommands.ts";
import { approvalWakeMessageId } from "./delegatedApprovalWake.ts";

/** The message DelegatedRequestTimeout.ts `wakeParent` sends. */
const approvalWake = (parent: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "approval wake",
  threadId: parent,
  build: (ctx, threadId) =>
    Effect.succeed({
      type: "message.dispatch",
      commandId: ctx.nextCommandId("approval-wake"),
      threadId,
      messageId: approvalWakeMessageId(threadId, RuntimeRequestId.make("request:approval")),
      text: "Delegated task is blocked on a permission prompt",
      notification: {
        source: { kind: "delegated_task", taskIds: [] },
        outcome: "unknown",
        summary: "Delegated task needs approval",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    }),
});

// Upstream keeps an unread delegated result pending until the parent gets it again. The
// approval wake shares the result's source kind, but nothing sends it again.
describe("Fork: an approval wake the parent never read is not an owed result", () => {
  const story = Story.make({
    name: "delegated-approval-wake",
    continueThreadsAfterServerUpdate: false,
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect.each(["a restart", "Stop"] as const)("is cancelled when %s cuts the turn", (cutBy) => {
    const parent = Thread.ref("approval-wake-parent");
    return story(
      Story.runningTurn(parent, "delegate the cleanup"),
      Story.when(approvalWake(parent)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /permission prompt/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(parent, { status: "pending" })),
      ...(cutBy === "Stop"
        ? [
            Story.when(Thread.stop(parent)),
            Story.call(Provider.interruptTurn, { threadId: parent }),
            Story.emit(Provider.noWait(Provider.steerUpdated(parent, { status: "cancelled" }))),
          ]
        : []),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.runs, 1);
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
          ["cancelled"],
        );
      }),
    );
  });

  it.effect("leaves nothing to recover when Stop cuts the Pi compaction that held it", () => {
    const parent = Thread.ref("approval-wake-pi-parent");
    const unreadSteerThreads: Array<ReadonlyArray<ThreadId>> = [];
    const piStory = Story.make({
      name: "delegated-approval-wake-pi",
      continueThreadsAfterServerUpdate: false,
      providers: { pi: { driver: "pi" } },
      wrapProjectionStore: (store) => ({
        ...store,
        getRecoveryThreadIds: (kind) =>
          store
            .getRecoveryThreadIds(kind)
            .pipe(
              Effect.tap((threadIds) =>
                Effect.sync(() => kind === "unread-steers" && unreadSteerThreads.push(threadIds)),
              ),
            ),
      }),
    });
    return piStory(
      Story.runningTurn(parent, "delegate the cleanup"),
      Story.when(approvalWake(parent)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /permission prompt/ }),
      Story.succeed(Provider.steerTurn),
      // The receipts the Pi adapter sends for a steer it holds while Pi compacts.
      Story.emit(Provider.steerUpdated(parent, { status: "pending" })),
      Story.when(Thread.stop(parent)),
      Story.call(Provider.interruptTurn, { threadId: parent }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.noWait(Provider.steerUpdated(parent, { status: "cancelled" }))),
      Story.emit(Provider.turnInterrupted(parent)),
      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.runs.map((run) => run.status),
          ["interrupted"],
        );
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
          ["cancelled"],
        );
        assert.deepEqual(unreadSteerThreads, [[]]);
      }),
    );
  });
});
