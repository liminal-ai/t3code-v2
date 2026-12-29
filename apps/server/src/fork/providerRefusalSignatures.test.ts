import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { acpUnfinishedStopMessage } from "@t3tools/provider-acp/server/adapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

import { matchRefusal } from "./providerRefusalSignatures.ts";

const CYBER = "This content was flagged for possible cybersecurity risk.";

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
])("reads $name as $signature", ({ driver, failure, signature }) => {
  assert.equal(matchRefusal(failure, ProviderDriverKind.make(driver)), signature);
});
