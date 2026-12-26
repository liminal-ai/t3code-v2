import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import type { AtomCommandResult } from "../../state/runtime.ts";
import { type AgentPinCommands, pinThreadAsAgent, unpinAgentThread } from "./agentPin.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

type Step = "pin" | "unpin" | "setTag";
type Result = AtomCommandResult<unknown, unknown>;

const success: Result = AsyncResult.success(undefined);
const failure = (message: string): Result => AsyncResult.failure(Cause.fail(new Error(message)));

/** Records each command it runs, and fails the steps named in `fail`. */
function recordingCommands(fail: Partial<Record<Step, Result>> = {}) {
  const calls: Array<{ step: Step; target: ScopedThreadRef; tagged?: boolean; tag?: string }> = [];
  const commands: AgentPinCommands = {
    pinThread: async (target) => {
      calls.push({ step: "pin", target });
      return fail.pin ?? success;
    },
    unpinThread: async (target) => {
      calls.push({ step: "unpin", target });
      return fail.unpin ?? success;
    },
    setTag: async (target, tag, tagged) => {
      calls.push({ step: "setTag", target, tag, tagged });
      return fail.setTag ?? success;
    },
  };
  return { calls, commands };
}

const target: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-a"),
  threadId: ThreadId.make("thread-a"),
};

describe("pinThreadAsAgent", () => {
  it("pins, then tags the thread as an agent", async () => {
    const { calls, commands } = recordingCommands();
    expect((await pinThreadAsAgent(target, commands))._tag).toBe("Success");
    expect(calls).toEqual([
      { step: "pin", target },
      { step: "setTag", target, tag: AGENT_THREAD_TAG, tagged: true },
    ]);
  });

  it("does not tag a thread it failed to pin", async () => {
    const pinFailure = failure("pin down");
    const { calls, commands } = recordingCommands({ pin: pinFailure });
    expect(await pinThreadAsAgent(target, commands)).toBe(pinFailure);
    expect(calls.map((call) => call.step)).toEqual(["pin"]);
  });

  it("leaves the pin in place when the tag fails", async () => {
    const tagFailure = failure("tag down");
    const { calls, commands } = recordingCommands({ setTag: tagFailure });
    expect(await pinThreadAsAgent(target, commands)).toBe(tagFailure);
    expect(calls.map((call) => call.step)).toEqual(["pin", "setTag"]);
  });
});

describe("unpinAgentThread", () => {
  it("clears the agent tag, then unpins", async () => {
    const { calls, commands } = recordingCommands();
    expect((await unpinAgentThread(target, commands))._tag).toBe("Success");
    expect(calls).toEqual([
      { step: "setTag", target, tag: AGENT_THREAD_TAG, tagged: false },
      { step: "unpin", target },
    ]);
  });

  it("does not unpin a thread whose tag it failed to clear", async () => {
    const tagFailure = failure("tag down");
    const { calls, commands } = recordingCommands({ setTag: tagFailure });
    expect(await unpinAgentThread(target, commands)).toBe(tagFailure);
    expect(calls.map((call) => call.step)).toEqual(["setTag"]);
  });

  it("leaves the tag cleared when the unpin fails", async () => {
    const unpinFailure = failure("unpin down");
    const { calls, commands } = recordingCommands({ unpin: unpinFailure });
    expect(await unpinAgentThread(target, commands)).toBe(unpinFailure);
    expect(calls.map((call) => call.step)).toEqual(["setTag", "unpin"]);
  });
});

it("sends every step to the target's own environment", async () => {
  const other: ScopedThreadRef = {
    environmentId: EnvironmentId.make("env-b"),
    threadId: ThreadId.make("thread-b"),
  };
  const { calls, commands } = recordingCommands();
  await pinThreadAsAgent(target, commands);
  await unpinAgentThread(other, commands);
  expect(calls.map((call) => [call.step, call.target])).toEqual([
    ["pin", target],
    ["setTag", target],
    ["setTag", other],
    ["unpin", other],
  ]);
});
