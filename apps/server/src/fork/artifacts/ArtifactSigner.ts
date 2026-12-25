import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import type * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

/** Signs artifact delivery grants with a key no other signed URL shares. */
export class ArtifactSigner extends Context.Service<
  ArtifactSigner,
  PayloadSigner.PayloadSigner<ServerSecretStore.SecretStoreError>
>()("t3/fork/artifacts/ArtifactSigner") {}

export const layer = Layer.effect(
  ArtifactSigner,
  PayloadSigner.make("artifact-delivery-signing-key"),
);
