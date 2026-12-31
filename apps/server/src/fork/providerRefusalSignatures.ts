import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

interface RefusalSignature {
  readonly id: string;
  readonly matches: (
    failure: OrchestrationV2ProviderFailure,
    driver: ProviderDriverKind,
  ) => boolean;
}

const SIGNATURES: ReadonlyArray<RefusalSignature> = [
  {
    id: "openai-cyber",
    matches: (failure) => /flagged for possible cybersecurity risk/iu.test(failure.message),
  },
  // Claude Code's wordings, current and older, from https://code.claude.com/docs/en/errors, read
  // 2026-12-31. Anthropic does not promise them, so the row on the code comes last: it still fires
  // for a new wording, once the adapter reports the `refusal` stop reason as the failure's code.
  {
    id: "claude-safeguard-flag",
    matches: (failure, driver) =>
      driver === CLAUDE_DRIVER &&
      /safeguards flagged|safety measures that flagged/iu.test(failure.message),
  },
  {
    id: "claude-usage-policy",
    matches: (failure, driver) =>
      driver === CLAUDE_DRIVER &&
      /help with this\. Start a new session|violate our Usage Policy/iu.test(failure.message),
  },
  {
    id: "claude-refusal",
    matches: (failure, driver) => driver === CLAUDE_DRIVER && failure.code === "refusal",
  },
];

export const matchRefusal = (
  failure: OrchestrationV2ProviderFailure,
  driver: ProviderDriverKind,
): string | null => SIGNATURES.find(({ matches }) => matches(failure, driver))?.id ?? null;
