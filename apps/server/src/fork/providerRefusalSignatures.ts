import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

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
];

export const matchRefusal = (
  failure: OrchestrationV2ProviderFailure,
  driver: ProviderDriverKind,
): string | null => SIGNATURES.find(({ matches }) => matches(failure, driver))?.id ?? null;
