import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { acpUnfinishedStopMessage } from "@t3tools/provider-acp/server/adapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

import { matchRefusal } from "./providerRefusalSignatures.ts";

const CYBER = "This content was flagged for possible cybersecurity risk.";
const SAFEGUARD_FLAG = "API Error: Example 9.1's safeguards flagged this message.";
const USAGE_POLICY =
  "API Error: Example 9.1 can't help with this. Start a new session to continue.";

it.each<{
  readonly name: string;
  readonly driver: string;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly signature: string | null;
}>([
  {
    name: "OpenAI's cybersecurity check through Pi",
    driver: "pi",
    failure: makeProviderFailure({ message: `Error: ${CYBER} Try again.`, class: "unknown" }),
    signature: "openai-cyber",
  },
  {
    name: "the same check in another case, through Codex",
    driver: "codex",
    failure: makeProviderFailure({ message: CYBER.toUpperCase(), class: "provider_error" }),
    signature: "openai-cyber",
  },
  {
    name: "the check mislabeled as a usage limit",
    driver: "codex",
    failure: makeProviderFailure({ message: CYBER, class: "usage_limit" }),
    signature: "openai-cyber",
  },
  {
    name: "a generic ACP refusal",
    driver: "acpRegistry",
    failure: makeProviderFailure({
      message: acpUnfinishedStopMessage("refusal"),
      code: "refusal",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "a usage limit",
    driver: "codex",
    failure: makeProviderFailure({ message: "Usage limit reached.", class: "usage_limit" }),
    signature: null,
  },
  {
    name: "a plain provider error",
    driver: "claudeAgent",
    failure: makeProviderFailure({ message: "The server had an error.", class: "provider_error" }),
    signature: null,
  },
  {
    name: "Claude's safeguard flag",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: SAFEGUARD_FLAG,
      code: "api_error",
      class: "provider_error",
    }),
    signature: "claude-safeguard-flag",
  },
  {
    name: "the flag from a model with automatic fallback",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "API Error: Example 9.1's safeguards flagged this session.",
      code: "api_error",
      class: "provider_error",
    }),
    signature: "claude-safeguard-flag",
  },
  {
    name: "the flag for an image",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "API Error: Example 9.1's safeguards flagged an image in this session.",
      code: "api_error",
      class: "provider_error",
    }),
    signature: "claude-safeguard-flag",
  },
  {
    name: "the flag before Claude Code 2.1.219",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message:
        "API Error: Example 9.1 has safety measures that flagged this message for a cybersecurity topic.",
      code: "api_error",
      class: "provider_error",
    }),
    signature: "claude-safeguard-flag",
  },
  {
    name: "Claude's Usage Policy refusal",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: USAGE_POLICY,
      code: "api_error",
      class: "provider_error",
    }),
    signature: "claude-usage-policy",
  },
  {
    name: "the Usage Policy refusal before Claude Code 2.1.219",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message:
        "API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).",
      code: "api_error",
      class: "provider_error",
    }),
    signature: "claude-usage-policy",
  },
  {
    name: "Claude's safeguard flag with the refusal code",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: SAFEGUARD_FLAG,
      code: "refusal",
      class: "provider_error",
    }),
    signature: "claude-safeguard-flag",
  },
  {
    name: "Claude's Usage Policy refusal with the refusal code",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: USAGE_POLICY,
      code: "refusal",
      class: "provider_error",
    }),
    signature: "claude-usage-policy",
  },
  {
    name: "Claude's refusal code with a new wording",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "API Error: Example 9.1 stopped here.",
      code: "refusal",
      class: "provider_error",
    }),
    signature: "claude-refusal",
  },
  {
    name: "a refusal code from another driver",
    driver: "cursor",
    failure: makeProviderFailure({
      message: "The agent stopped.",
      code: "refusal",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude's safeguard wording from another driver",
    driver: "codex",
    failure: makeProviderFailure({
      message: SAFEGUARD_FLAG,
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude's Usage Policy wording from another driver",
    driver: "codex",
    failure: makeProviderFailure({
      message: USAGE_POLICY,
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude's usage limit",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "Claude usage limit reached. Send the message again once the limit resets.",
      code: "api_error",
      class: "usage_limit",
    }),
    signature: null,
  },
  {
    name: "Claude's 429",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "API Error: Request rejected (429) · this may be a temporary capacity issue.",
      code: "api_error_429",
      class: "usage_limit",
    }),
    signature: null,
  },
  {
    name: "Claude's 529 overload",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "Claude API is overloaded (529). Try again shortly.",
      code: "api_error_529",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude's failed authentication",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "Claude API authentication failed.",
      code: "authentication_failed",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "a Claude account on hold",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message:
        "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted",
      code: "account_on_hold",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude's connection error",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "API Error: Connection error.",
      code: "api_error",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude Code's process exit",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "Claude Code process exited with code 1",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude Code's refusal to start as root",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message:
        "Claude Code exited before it started: --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons",
      code: "ClaudeCodeRootRefusalError",
      class: "provider_error",
    }),
    signature: null,
  },
  {
    name: "Claude's fast-mode overage notice",
    driver: "claudeAgent",
    failure: makeProviderFailure({
      message: "Fast mode was not applied. Claude is answering at standard speed.",
      code: "fast-mode-overage-rejected",
      class: "provider_error",
    }),
    signature: null,
  },
])("reads $name as $signature", ({ driver, failure, signature }) => {
  assert.equal(matchRefusal(failure, ProviderDriverKind.make(driver)), signature);
});
