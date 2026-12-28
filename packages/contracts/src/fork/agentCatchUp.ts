import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { IsoDateTime, MessageId, NonNegativeInt, ThreadId } from "../baseSchemas.ts";

/** Where things stand in a few lines, for someone coming back to an agent. */
export const AgentCatchUpGlance = Schema.Struct({
  goal: Schema.String,
  progress: Schema.String,
  now: Schema.String,
  next: Schema.String,
  /** Null when nothing in the conversation waits for the user. */
  needsYou: Schema.NullOr(Schema.String),
});
export type AgentCatchUpGlance = typeof AgentCatchUpGlance.Type;

/** A question the conversation left open, restated so that it can be answered on its own. */
export const AgentCatchUpDecision = Schema.Struct({
  subject: Schema.String,
  question: Schema.String,
  whyItMatters: Schema.String,
  options: Schema.Array(Schema.String),
  recommendation: Schema.NullOr(Schema.String),
  consequence: Schema.NullOr(Schema.String),
  sourceMessageIds: Schema.Array(MessageId),
});
export type AgentCatchUpDecision = typeof AgentCatchUpDecision.Type;

export const AgentCatchUpFyi = Schema.Struct({
  summary: Schema.String,
  sourceMessageIds: Schema.Array(MessageId),
});
export type AgentCatchUpFyi = typeof AgentCatchUpFyi.Type;

/** What a model wrote about the thread. Everything outside it is recorded by the server. */
export const AgentCatchUpBrief = Schema.Struct({
  glance: AgentCatchUpGlance,
  decisions: Schema.Array(AgentCatchUpDecision),
  fyis: Schema.Array(AgentCatchUpFyi),
});
export type AgentCatchUpBrief = typeof AgentCatchUpBrief.Type;

/** A message the brief cites, with what a link needs to land on it in a thread nobody loaded. */
export const AgentCatchUpSource = Schema.Struct({
  messageId: MessageId,
  role: Schema.Literals(["user", "assistant"]),
  sentAt: IsoDateTime,
  /** Words that occur once in the rendered reply. Null when a link can only open the thread. */
  quote: Schema.NullOr(Schema.String),
});
export type AgentCatchUpSource = typeof AgentCatchUpSource.Type;

export const AgentCatchUp = Schema.Struct({
  threadId: ThreadId,
  status: Schema.Literals(["ready", "generating", "unavailable"]),
  /** The last brief for this absence. It stays while a newer one is generated or fails. */
  brief: Schema.NullOr(AgentCatchUpBrief),
  sources: Schema.Array(AgentCatchUpSource),
  generatedAt: Schema.NullOr(IsoDateTime),
  /** The newest message and run the brief read, and when that message was sent. */
  throughMessageId: Schema.NullOr(MessageId),
  throughAt: Schema.NullOr(IsoDateTime),
  throughRunOrdinal: Schema.NullOr(NonNegativeInt),
  /** The user's own last message, which the brief starts from. A visit is not one. */
  lastHumanMessageId: Schema.NullOr(MessageId),
  /** When it was sent, or when the thread began if the user never wrote in it. */
  lastHumanAt: IsoDateTime,
  model: Schema.NullOr(Schema.String),
  /** Why the last attempt failed. Set only while `unavailable`. */
  error: Schema.NullOr(Schema.String),
});
export type AgentCatchUp = typeof AgentCatchUp.Type;

export const AgentCatchUpEvent = Schema.Union([
  /** Every catch-up the server holds. First on each subscription. */
  Schema.Struct({ type: Schema.Literal("snapshot"), catchUps: Schema.Array(AgentCatchUp) }),
  Schema.Struct({ type: Schema.Literal("updated"), catchUp: AgentCatchUp }),
  Schema.Struct({ type: Schema.Literal("removed"), threadId: ThreadId }),
]);
export type AgentCatchUpEvent = typeof AgentCatchUpEvent.Type;

export class AgentCatchUpError extends Schema.TaggedError<AgentCatchUpError>()(
  "AgentCatchUpError",
  { message: Schema.String },
) {}

export const FORK_AGENT_CATCH_UP_WS_METHODS = {
  list: "forkAgentCatchUp.list",
  get: "forkAgentCatchUp.get",
  refresh: "forkAgentCatchUp.refresh",
  subscribe: "forkAgentCatchUp.subscribe",
} as const;

export const FORK_AGENT_CATCH_UP_RPC_SCOPES = {
  [FORK_AGENT_CATCH_UP_WS_METHODS.list]: AuthOrchestrationReadScope,
  [FORK_AGENT_CATCH_UP_WS_METHODS.get]: AuthOrchestrationReadScope,
  // It spends the user's model usage.
  [FORK_AGENT_CATCH_UP_WS_METHODS.refresh]: AuthOrchestrationOperateScope,
  [FORK_AGENT_CATCH_UP_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
} as const;

const rpcError = Schema.Union([AgentCatchUpError, EnvironmentAuthorizationError]);
const ThreadInput = Schema.Struct({ threadId: ThreadId });

export const FORK_AGENT_CATCH_UP_RPCS = [
  Rpc.make(FORK_AGENT_CATCH_UP_WS_METHODS.list, {
    payload: Schema.Struct({}),
    success: Schema.Array(AgentCatchUp),
    error: rpcError,
  }),
  Rpc.make(FORK_AGENT_CATCH_UP_WS_METHODS.get, {
    payload: ThreadInput,
    success: Schema.NullOr(AgentCatchUp),
    error: rpcError,
  }),
  /** Starts a new brief, or joins the one under way, and answers with its state at once. */
  Rpc.make(FORK_AGENT_CATCH_UP_WS_METHODS.refresh, {
    payload: ThreadInput,
    success: AgentCatchUp,
    error: rpcError,
  }),
  Rpc.make(FORK_AGENT_CATCH_UP_WS_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: AgentCatchUpEvent,
    error: rpcError,
    stream: true,
  }),
] as const;
