import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AgentCatchUpError,
  FORK_AGENT_CATCH_UP_WS_METHODS,
} from "@t3tools/contracts/fork/agentCatchUp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AgentCatchUpService } from "./AgentCatchUpService.ts";

const M = FORK_AGENT_CATCH_UP_WS_METHODS;

export const RPC_AGGREGATES = {
  [M.list]: "forkAgentCatchUp",
  [M.get]: "forkAgentCatchUp",
  [M.refresh]: "forkAgentCatchUp",
  [M.subscribe]: "forkAgentCatchUp",
} as const;

const unavailableError = () =>
  new AgentCatchUpError({ message: "Catch-ups are not available on this server." });
const unavailable = () => Effect.fail(unavailableError());

/** Every catch-up RPC; harnesses built without the service answer with an error. */
export const wsHandlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(AgentCatchUpService);
  if (Option.isNone(service)) {
    return {
      [M.list]: unavailable,
      [M.get]: unavailable,
      [M.refresh]: unavailable,
      [M.subscribe]: () => Stream.fail(unavailableError()),
    } as const;
  }
  const catchUps = service.value;
  return {
    [M.list]: () => catchUps.list,
    [M.get]: (input: { readonly threadId: ThreadId }) => catchUps.get(input.threadId),
    [M.refresh]: (input: { readonly threadId: ThreadId }) => catchUps.refresh(input.threadId),
    [M.subscribe]: () => catchUps.subscribe,
  } as const;
});
