import {
  ArtifactError,
  FORK_ARTIFACTS_WS_METHODS,
  type ArtifactDeliveryGrantInput,
  type ArtifactProjectInput,
  type ArtifactSetDefaultGithubOrgInput,
  type ArtifactSubscribeInput,
} from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ArtifactDelivery } from "./ArtifactDelivery.ts";
import { ArtifactService } from "./ArtifactService.ts";

const M = FORK_ARTIFACTS_WS_METHODS;

export const RPC_AGGREGATES = {
  [M.list]: "forkArtifacts",
  [M.get]: "forkArtifacts",
  [M.history]: "forkArtifacts",
  [M.deliveryGrant]: "forkArtifacts",
  [M.getRemote]: "forkArtifacts",
  [M.create]: "forkArtifacts",
  [M.update]: "forkArtifacts",
  [M.move]: "forkArtifacts",
  [M.delete]: "forkArtifacts",
  [M.restore]: "forkArtifacts",
  [M.archive]: "forkArtifacts",
  [M.unarchive]: "forkArtifacts",
  [M.promote]: "forkArtifacts",
  [M.present]: "forkArtifacts",
  [M.createRemote]: "forkArtifacts",
  [M.connectRemote]: "forkArtifacts",
  [M.syncRemote]: "forkArtifacts",
  [M.disconnectRemote]: "forkArtifacts",
  [M.setDefaultGithubOrg]: "forkArtifacts",
  [M.subscribe]: "forkArtifacts",
} as const;

const handlersFor = (service: ArtifactService["Service"], delivery: ArtifactDelivery["Service"]) =>
  ({
    [M.list]: service.list,
    [M.get]: service.get,
    [M.history]: service.history,
    [M.deliveryGrant]: (input: ArtifactDeliveryGrantInput) =>
      delivery.issueGrant({
        projectId: input.projectId,
        key: input.key,
        revision: input.revision,
        download: input.disposition === "download",
      }),
    [M.getRemote]: (input: ArtifactProjectInput) => service.getRemote(input.projectId),
    [M.create]: service.create,
    [M.update]: service.update,
    [M.move]: service.move,
    [M.delete]: service.delete,
    [M.restore]: service.restore,
    [M.archive]: service.archive,
    [M.unarchive]: service.unarchive,
    [M.promote]: service.promoteAttachment,
    [M.present]: service.presentArtifact,
    [M.createRemote]: service.createRemote,
    [M.connectRemote]: service.connectRemote,
    [M.syncRemote]: service.syncRemote,
    [M.disconnectRemote]: (input: ArtifactProjectInput) =>
      service.disconnectRemote(input.projectId),
    [M.setDefaultGithubOrg]: (input: ArtifactSetDefaultGithubOrgInput) =>
      service.setDefaultGithubOrg(input.org),
    [M.subscribe]: (input: ArtifactSubscribeInput) =>
      service.subscribe(
        input.projectId,
        input.includeReady === true ? { includeReady: true } : undefined,
      ),
  }) as const;

const unavailableError = () =>
  new ArtifactError({
    code: "storage_error",
    message: "Artifacts are not available on this server.",
  });
const unavailable = () => Effect.fail(unavailableError());

const unavailableHandlers = {
  [M.list]: unavailable,
  [M.get]: unavailable,
  [M.history]: unavailable,
  [M.deliveryGrant]: unavailable,
  [M.getRemote]: unavailable,
  [M.create]: unavailable,
  [M.update]: unavailable,
  [M.move]: unavailable,
  [M.delete]: unavailable,
  [M.restore]: unavailable,
  [M.archive]: unavailable,
  [M.unarchive]: unavailable,
  [M.promote]: unavailable,
  [M.present]: unavailable,
  [M.createRemote]: unavailable,
  [M.connectRemote]: unavailable,
  [M.syncRemote]: unavailable,
  [M.disconnectRemote]: unavailable,
  [M.setDefaultGithubOrg]: unavailable,
  [M.subscribe]: () => Stream.fail(unavailableError()),
} as const;

/** Every artifact RPC; harnesses built without the artifact layers answer with an error. */
export const wsHandlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(ArtifactService);
  const delivery = yield* Effect.serviceOption(ArtifactDelivery);
  if (Option.isSome(service) && Option.isSome(delivery)) {
    return handlersFor(service.value, delivery.value);
  }
  return unavailableHandlers;
});
