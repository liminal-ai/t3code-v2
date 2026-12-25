import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";

export const REDACTED = "[redacted]";

const AUTHORIZATION_ASSIGNMENT = /(T3_ACP_MCP_AUTHORIZATION[\s"'\\:=]*Bearer[ \t]+)[\w.~+/=-]+/gi;
const INSTANCE_SECRET_FLAG = /(--instance-secret(?:=|[ \t]+)(?:\\?["'])?)(?!-)[^\s"'\\]+/g;
const SHORTEST_TOKEN_SAFE_TO_REPLACE = 32;
const SHORTEST_TOKEN_PREFIX_TO_REDACT = 8;

const TOOL_RESULT_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_search",
  "web_search",
]);

function redactTrailingTokenPrefix(text: string, token: string): string {
  for (let length = token.length - 1; length >= SHORTEST_TOKEN_PREFIX_TO_REDACT; length--) {
    if (text.endsWith(token.slice(0, length))) return text.slice(0, -length) + REDACTED;
  }
  return text;
}

export function redactCommandSecrets(text: string, tokens: ReadonlyArray<string> = []): string {
  let redacted = text;
  for (const token of tokens) {
    redacted = redactTrailingTokenPrefix(redacted.replaceAll(token, REDACTED), token);
  }
  return redacted
    .replace(AUTHORIZATION_ASSIGNMENT, `$1${REDACTED}`)
    .replace(INSTANCE_SECRET_FLAG, `$1${REDACTED}`);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

function redactValue<T>(value: T, tokens: ReadonlyArray<string>): T {
  if (typeof value === "string") return redactCommandSecrets(value, tokens) as T;
  if (Array.isArray(value)) {
    const next = value.map((entry) => redactValue(entry, tokens));
    return next.some((entry, index) => entry !== value[index]) ? (next as T) : value;
  }
  if (!isPlainObject(value)) return value;
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      const redacted = redactValue(entry, tokens);
      changed ||= redacted !== entry;
      return [key, redacted];
    }),
  );
  return changed ? (next as T) : value;
}

export function redactTurnItemSecrets(
  item: OrchestrationV2TurnItem,
  tokens: ReadonlyArray<string> = [],
): OrchestrationV2TurnItem {
  return TOOL_RESULT_TYPES.has(item.type) ? redactValue(item, tokens) : item;
}

/** Redacts the item, and also the live bearer of the session's thread and of the item's thread. */
export const makeTurnItemRedactor = Effect.gen(function* () {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  return Effect.fnUntraced(function* (sessionThreadId: ThreadId, item: OrchestrationV2TurnItem) {
    if (!TOOL_RESULT_TYPES.has(item.type)) return item;
    const tokens: Array<string> = [];
    for (const threadId of new Set([sessionThreadId, item.threadId])) {
      const token = (yield* sessions.read(threadId))?.authorizationHeader.replace(
        /^Bearer\s+/i,
        "",
      );
      if (token !== undefined && token.length >= SHORTEST_TOKEN_SAFE_TO_REPLACE) tokens.push(token);
    }
    return redactValue(item, tokens);
  });
});
