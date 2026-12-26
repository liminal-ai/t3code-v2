/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  ArtifactSummary,
  FORK_ARTIFACTS_WS_METHODS,
  type ArtifactArchiveInput,
  type ArtifactConnectRemoteInput,
  type ArtifactCreateInput,
  type ArtifactCreateRemoteInput,
  type ArtifactDeleteInput,
  type ArtifactDeleteResult,
  type ArtifactDeliveryGrantInput,
  type ArtifactGetInput,
  type ArtifactHistoryEntry,
  type ArtifactHistoryInput,
  type ArtifactListResult,
  type ArtifactListStatus,
  type ArtifactMoveInput,
  type ArtifactMoveResult,
  type ArtifactPromoteInput,
  type ArtifactReadResult,
  type ArtifactRemoteView,
  type ArtifactRestoreInput,
  type ArtifactSyncRemoteInput,
  type ArtifactUnarchiveInput,
  type ArtifactUpdateInput,
} from "@t3tools/contracts/fork/artifacts";
import type * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../../connection/model.ts";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { resolveAssetUrl } from "../../state/assets.ts";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "../../state/runtime.ts";
import {
  ArtifactRequestError,
  listAllPages,
  toArtifactRequestError,
  uploadQuery,
  type ArtifactUploadTarget,
} from "./helpers.ts";

const M = FORK_ARTIFACTS_WS_METHODS;
const LIST_PAGE_SIZE = 500;
const ARTIFACT_UPLOAD_PATH = "/api/artifacts/upload";

/** A browser `File` or `Blob`, or bytes a native client read itself. */
export type ArtifactUploadBody = Blob | { readonly type: string; readonly bytes: Uint8Array };

export interface ArtifactUploadInput extends ArtifactUploadTarget {
  readonly file: ArtifactUploadBody;
}

export interface ForkArtifactsClient {
  /**
   * Every artifact in the project, read page by page so a large library is never cut short.
   * Active ones unless `status` says otherwise.
   */
  readonly list: (
    projectId: ProjectId,
    options?: { readonly status?: ArtifactListStatus },
  ) => Promise<ArtifactListResult>;
  readonly get: (input: ArtifactGetInput) => Promise<ArtifactReadResult>;
  readonly history: (input: ArtifactHistoryInput) => Promise<readonly ArtifactHistoryEntry[]>;
  /** A short-lived URL for a sandboxed frame or a download, resolved against the server. */
  readonly deliveryUrl: (input: ArtifactDeliveryGrantInput) => Promise<string>;
  readonly create: (input: ArtifactCreateInput) => Promise<ArtifactSummary>;
  readonly update: (input: ArtifactUpdateInput) => Promise<ArtifactSummary>;
  readonly move: (input: ArtifactMoveInput) => Promise<ArtifactMoveResult>;
  readonly delete: (input: ArtifactDeleteInput) => Promise<ArtifactDeleteResult>;
  readonly restore: (input: ArtifactRestoreInput) => Promise<ArtifactSummary>;
  readonly archive: (input: ArtifactArchiveInput) => Promise<ArtifactSummary>;
  readonly unarchive: (input: ArtifactUnarchiveInput) => Promise<ArtifactSummary>;
  readonly promote: (input: ArtifactPromoteInput) => Promise<ArtifactSummary>;
  readonly upload: (input: ArtifactUploadInput) => Promise<ArtifactSummary>;
  readonly getRemote: (projectId: ProjectId) => Promise<ArtifactRemoteView>;
  readonly setDefaultGithubOrg: (org: string | null) => Promise<string | null>;
  readonly createRemote: (input: ArtifactCreateRemoteInput) => Promise<ArtifactRemoteView>;
  readonly connectRemote: (input: ArtifactConnectRemoteInput) => Promise<ArtifactRemoteView>;
  readonly syncRemote: (input: ArtifactSyncRemoteInput) => Promise<ArtifactRemoteView>;
  readonly disconnectRemote: (projectId: ProjectId) => Promise<ArtifactRemoteView>;
  /** Reads text from a delivery grant URL, which needs no session. */
  readonly readGrantedText: (url: string) => Promise<string>;
  /** An authenticated server path (a direct or viewer link) as a full URL. */
  readonly absoluteUrl: (path: string) => string | null;
}

export interface ForkArtifactsClientOptions<R, E> {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  /** The environment's prepared connection, or `null` while it has none. */
  readonly getConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly fetch: typeof globalThis.fetch;
}

const decodeSummary = Schema.decodeUnknownSync(ArtifactSummary);

const unavailable = (message: string, cause?: unknown) =>
  new ArtifactRequestError({
    code: "unavailable",
    message,
    ...(cause === undefined ? {} : { cause }),
  });

// A Blob may have its own `bytes()` method, so only a Uint8Array marks the native shape.
const rawBytes = (body: ArtifactUploadBody): Uint8Array | null =>
  "bytes" in body && body.bytes instanceof Uint8Array ? body.bytes : null;

const bodySize = (body: ArtifactUploadBody) => rawBytes(body)?.byteLength ?? (body as Blob).size;

const bodyBytes = async (body: ArtifactUploadBody) =>
  rawBytes(body) ?? new Uint8Array(await (body as Blob).arrayBuffer());

function sessionRequestInit(connection: PreparedConnection) {
  const authorization = connection.httpAuthorization;
  if (authorization?._tag === "Dpop") {
    throw unavailable(
      "Open this from the host's own T3 page; a T3 Connect session cannot fetch it.",
    );
  }
  return {
    // A session cookie authenticates only when the request carries credentials.
    credentials: authorization === null ? ("include" as const) : ("omit" as const),
    headers:
      authorization?._tag === "Bearer"
        ? { authorization: `Bearer ${authorization.token}` }
        : ({} as Record<string, string>),
  };
}

async function failureMessage(response: Response, fallback: string): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  return typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string"
    ? body.error
    : fallback;
}

/**
 * Builds each environment's artifact client. Requests go through `forkArtifacts.*` RPC on the
 * environment's session. Cookie and bearer sessions post uploads to the upload route; a T3
 * Connect session signs each request with a DPoP proof that only the connection holds, so it
 * sends the bytes over RPC instead.
 */
export function createForkArtifactsClientFactory<R, E>(
  options: ForkArtifactsClientOptions<R, E>,
): (environmentId: EnvironmentId) => ForkArtifactsClient {
  const { runtime, registry, getConnection, fetch } = options;
  const commands = {
    list: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:list",
      tag: M.list,
    }),
    get: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:get",
      tag: M.get,
    }),
    history: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:history",
      tag: M.history,
    }),
    deliveryGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:delivery-grant",
      tag: M.deliveryGrant,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:create",
      tag: M.create,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:update",
      tag: M.update,
    }),
    move: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:move",
      tag: M.move,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:delete",
      tag: M.delete,
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:restore",
      tag: M.restore,
    }),
    archive: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:archive",
      tag: M.archive,
    }),
    unarchive: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:unarchive",
      tag: M.unarchive,
    }),
    promote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:promote",
      tag: M.promote,
    }),
    getRemote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:get-remote",
      tag: M.getRemote,
    }),
    setDefaultGithubOrg: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:set-default-github-org",
      tag: M.setDefaultGithubOrg,
    }),
    createRemote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:create-remote",
      tag: M.createRemote,
    }),
    connectRemote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:connect-remote",
      tag: M.connectRemote,
    }),
    syncRemote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:sync-remote",
      tag: M.syncRemote,
    }),
    disconnectRemote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-artifacts:disconnect-remote",
      tag: M.disconnectRemote,
    }),
  };

  type Commands = typeof commands;
  type CommandInput<K extends keyof Commands> = Parameters<Commands[K]["run"]>[1]["input"];
  type CommandOutput<K extends keyof Commands> = Effect.Success<ReturnType<Commands[K]["run"]>>;

  async function run<K extends keyof Commands>(
    environmentId: EnvironmentId,
    name: K,
    input: CommandInput<K>,
  ): Promise<CommandOutput<K>> {
    const command = commands[name] as unknown as Parameters<typeof runAtomCommand>[1];
    const result = await runAtomCommand(
      registry,
      command,
      { environmentId, input },
      { reportFailure: false },
    );
    if (result._tag === "Success") return result.value as CommandOutput<K>;
    throw toArtifactRequestError(squashAtomCommandFailure(result));
  }

  async function readGrantedText(url: string): Promise<string> {
    let response: Response;
    try {
      response = await fetch(url, { credentials: "omit" });
    } catch (cause) {
      throw unavailable("The file could not be read.", cause);
    }
    if (!response.ok) {
      throw new ArtifactRequestError({
        code: response.status === 404 ? "not_found" : "unavailable",
        message: `The file could not be read (${response.status}).`,
      });
    }
    return response.text();
  }

  async function uploadOverHttp(
    connection: PreparedConnection,
    input: ArtifactUploadInput,
  ): Promise<ArtifactSummary> {
    const init = sessionRequestInit(connection);
    const url = resolveAssetUrl(
      connection.httpBaseUrl,
      `${ARTIFACT_UPLOAD_PATH}?${uploadQuery(input).toString()}`,
    );
    if (url === null) throw unavailable("The server URL is invalid.");
    const body = input.file;
    const bytes = rawBytes(body);
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        method: "POST",
        body: bytes === null ? (body as Blob) : (bytes as Uint8Array<ArrayBuffer>),
        headers: { ...init.headers, "content-type": body.type || "application/octet-stream" },
      });
    } catch (cause) {
      throw unavailable("Upload failed.", cause);
    }
    if (!response.ok) {
      throw new ArtifactRequestError({
        code: response.status === 409 ? "already_exists" : "invalid_input",
        message: await failureMessage(response, `Upload rejected (${response.status}).`),
      });
    }
    return decodeSummary(await response.json());
  }

  async function upload(
    environmentId: EnvironmentId,
    input: ArtifactUploadInput,
  ): Promise<ArtifactSummary> {
    if (bodySize(input.file) > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      throw new ArtifactRequestError({
        code: "invalid_input",
        message: "Files can be up to 50 MB.",
      });
    }
    const connection = getConnection(environmentId);
    if (connection === null) throw unavailable("This environment is not connected.");
    if (connection.httpAuthorization?._tag !== "Dpop") return uploadOverHttp(connection, input);
    const base64 = Base64.encode(await bodyBytes(input.file));
    return run(environmentId, "create", {
      projectId: input.projectId,
      path: input.path,
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.extractZip ? { siteZipBase64: base64 } : { content: base64, encoding: "base64" }),
      actor: {
        kind: "user",
        label: "User",
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
    });
  }

  return (environmentId) => {
    const absoluteUrl = (path: string) => {
      const connection = getConnection(environmentId);
      return connection === null ? null : resolveAssetUrl(connection.httpBaseUrl, path);
    };
    return {
      list: (projectId, options) =>
        listAllPages((cursor) =>
          run(environmentId, "list", {
            projectId,
            ...(options?.status === undefined ? {} : { status: options.status }),
            limit: LIST_PAGE_SIZE,
            ...(cursor === null ? {} : { cursor }),
          }),
        ),
      get: (input) => run(environmentId, "get", input),
      history: (input) => run(environmentId, "history", input),
      deliveryUrl: async (input) => {
        const grant = await run(environmentId, "deliveryGrant", input);
        const url = absoluteUrl(grant.relativeUrl);
        if (url === null) throw unavailable("This environment is not connected.");
        return url;
      },
      create: (input) => run(environmentId, "create", input),
      update: (input) => run(environmentId, "update", input),
      move: (input) => run(environmentId, "move", input),
      delete: (input) => run(environmentId, "delete", input),
      restore: (input) => run(environmentId, "restore", input),
      archive: (input) => run(environmentId, "archive", input),
      unarchive: (input) => run(environmentId, "unarchive", input),
      promote: (input) => run(environmentId, "promote", input),
      upload: (input) => upload(environmentId, input),
      getRemote: (projectId) => run(environmentId, "getRemote", { projectId }),
      setDefaultGithubOrg: async (org) =>
        (await run(environmentId, "setDefaultGithubOrg", { org })).defaultGithubOrg,
      createRemote: (input) => run(environmentId, "createRemote", input),
      connectRemote: (input) => run(environmentId, "connectRemote", input),
      syncRemote: (input) => run(environmentId, "syncRemote", input),
      disconnectRemote: (projectId) => run(environmentId, "disconnectRemote", { projectId }),
      readGrantedText,
      absoluteUrl,
    };
  };
}
