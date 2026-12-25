/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { subscribe } from "@t3tools/client-runtime/rpc";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  ArtifactError,
  ArtifactErrorCode,
  ArtifactSummary,
  FORK_ARTIFACTS_WS_METHODS,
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
  type ArtifactMoveInput,
  type ArtifactMoveResult,
  type ArtifactPromoteInput,
  type ArtifactReadResult,
  type ArtifactRemoteView,
  type ArtifactRestoreInput,
  type ArtifactSyncRemoteInput,
  type ArtifactUpdateInput,
} from "@t3tools/contracts/fork/artifacts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readPreparedConnection } from "~/state/session";

const M = FORK_ARTIFACTS_WS_METHODS;
const LIST_PAGE_SIZE = 500;
const ARTIFACT_UPLOAD_PATH = "/api/artifacts/upload";

export interface ArtifactUploadInput {
  readonly projectId: ProjectId;
  readonly path: string;
  readonly file: Blob;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  /** Unpacks a `.zip` into a site whose folder is `path`. */
  readonly extractZip?: boolean | undefined;
  readonly threadId?: ThreadId | undefined;
}

export interface ArtifactsClient {
  /** Every artifact in the project, read page by page so a large library is never cut short. */
  readonly list: (projectId: ProjectId) => Promise<ArtifactListResult>;
  readonly get: (input: ArtifactGetInput) => Promise<ArtifactReadResult>;
  readonly history: (input: ArtifactHistoryInput) => Promise<readonly ArtifactHistoryEntry[]>;
  /** A short-lived URL for a sandboxed frame or a download, resolved against the server. */
  readonly deliveryUrl: (input: ArtifactDeliveryGrantInput) => Promise<string>;
  readonly create: (input: ArtifactCreateInput) => Promise<ArtifactSummary>;
  readonly update: (input: ArtifactUpdateInput) => Promise<ArtifactSummary>;
  readonly move: (input: ArtifactMoveInput) => Promise<ArtifactMoveResult>;
  readonly delete: (input: ArtifactDeleteInput) => Promise<ArtifactDeleteResult>;
  readonly restore: (input: ArtifactRestoreInput) => Promise<ArtifactSummary>;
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
  /** GETs an authenticated server path, such as a site's `.zip`, with this client's session. */
  readonly fetchDirect: (path: string) => Promise<Blob>;
  /** An authenticated server path (a direct or viewer link) as a full URL. */
  readonly absoluteUrl: (path: string) => string | null;
}

/** A refusal from the server, or a request that never reached it (`unavailable`). */
export class ArtifactRequestError extends Schema.TaggedError<ArtifactRequestError>()(
  "ArtifactRequestError",
  {
    code: Schema.Union([ArtifactErrorCode, Schema.Literal("unavailable")]),
    message: Schema.String,
    currentRevision: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isArtifactError = Schema.is(ArtifactError);
const isArtifactRequestError = Schema.is(ArtifactRequestError);

export function toArtifactRequestError(error: unknown): ArtifactRequestError {
  if (isArtifactRequestError(error)) return error;
  if (isArtifactError(error)) {
    return new ArtifactRequestError({
      code: error.code,
      message: error.message,
      currentRevision: error.currentRevision,
      cause: error,
    });
  }
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "The server could not be reached.";
  return new ArtifactRequestError({ code: "unavailable", message, cause: error });
}

const commands = {
  list: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:list",
    tag: M.list,
  }),
  get: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:get",
    tag: M.get,
  }),
  history: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:history",
    tag: M.history,
  }),
  deliveryGrant: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:delivery-grant",
    tag: M.deliveryGrant,
  }),
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:create",
    tag: M.create,
  }),
  update: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:update",
    tag: M.update,
  }),
  move: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:move",
    tag: M.move,
  }),
  delete: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:delete",
    tag: M.delete,
  }),
  restore: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:restore",
    tag: M.restore,
  }),
  promote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:promote",
    tag: M.promote,
  }),
  getRemote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:get-remote",
    tag: M.getRemote,
  }),
  setDefaultGithubOrg: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:set-default-github-org",
    tag: M.setDefaultGithubOrg,
  }),
  createRemote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:create-remote",
    tag: M.createRemote,
  }),
  connectRemote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:connect-remote",
    tag: M.connectRemote,
  }),
  syncRemote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:fork-artifacts:sync-remote",
    tag: M.syncRemote,
  }),
  disconnectRemote: createEnvironmentRpcCommand(connectionAtomRuntime, {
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
    appAtomRegistry,
    command,
    { environmentId, input },
    { reportFailure: false },
  );
  if (result._tag === "Success") return result.value as CommandOutput<K>;
  throw toArtifactRequestError(squashAtomCommandFailure(result));
}

const decodeSummary = Schema.decodeUnknownSync(ArtifactSummary);

function requireConnection(environmentId: EnvironmentId): PreparedConnection {
  const connection = readPreparedConnection(environmentId);
  if (connection === null) {
    throw new ArtifactRequestError({
      code: "unavailable",
      message: "This environment is not connected.",
    });
  }
  return connection;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function uploadQuery(input: Omit<ArtifactUploadInput, "file">): URLSearchParams {
  const params = new URLSearchParams({ projectId: input.projectId, path: input.path });
  if (input.title) params.set("title", input.title);
  if (input.description) params.set("description", input.description);
  if (input.extractZip) params.set("extractZip", "1");
  if (input.threadId) params.set("threadId", input.threadId);
  return params;
}

function sessionRequestInit(connection: PreparedConnection): RequestInit {
  const authorization = connection.httpAuthorization;
  if (authorization?._tag === "Dpop") {
    throw new ArtifactRequestError({
      code: "unavailable",
      message: "Open this from the host's own T3 page; a T3 Connect session cannot fetch it.",
    });
  }
  return {
    // A session cookie authenticates only when the request carries credentials.
    credentials: authorization === null ? "include" : "omit",
    headers:
      authorization?._tag === "Bearer" ? { authorization: `Bearer ${authorization.token}` } : {},
  };
}

function requireUrl(connection: PreparedConnection, path: string): string {
  const url = resolveAssetUrl(connection.httpBaseUrl, path);
  if (url === null) {
    throw new ArtifactRequestError({ code: "unavailable", message: "The server URL is invalid." });
  }
  return url;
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

async function fetchDirect(environmentId: EnvironmentId, path: string): Promise<Blob> {
  const connection = requireConnection(environmentId);
  const init = sessionRequestInit(connection);
  let response: Response;
  try {
    response = await fetch(requireUrl(connection, path), init);
  } catch (cause) {
    throw new ArtifactRequestError({ code: "unavailable", message: "Download failed.", cause });
  }
  if (!response.ok) {
    throw new ArtifactRequestError({
      code: response.status === 404 ? "not_found" : "unavailable",
      message: await failureMessage(response, `Download failed (${response.status}).`),
    });
  }
  return response.blob();
}

async function readGrantedText(url: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { credentials: "omit" });
  } catch (cause) {
    throw new ArtifactRequestError({
      code: "unavailable",
      message: "The file could not be read.",
      cause,
    });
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
  const url = requireUrl(connection, `${ARTIFACT_UPLOAD_PATH}?${uploadQuery(input).toString()}`);
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      method: "POST",
      body: input.file,
      headers: {
        ...init.headers,
        "content-type": input.file.type || "application/octet-stream",
      },
    });
  } catch (cause) {
    throw new ArtifactRequestError({ code: "unavailable", message: "Upload failed.", cause });
  }
  if (!response.ok) {
    throw new ArtifactRequestError({
      code: response.status === 409 ? "already_exists" : "invalid_input",
      message: await failureMessage(response, `Upload rejected (${response.status}).`),
    });
  }
  return decodeSummary(await response.json());
}

/**
 * Cookie and bearer sessions post the bytes to the upload route. A T3 Connect session signs each
 * request with a DPoP proof that only the connection holds, so it sends them over RPC instead.
 */
async function upload(
  environmentId: EnvironmentId,
  input: ArtifactUploadInput,
): Promise<ArtifactSummary> {
  if (input.file.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
    throw new ArtifactRequestError({
      code: "invalid_input",
      message: "Files can be up to 50 MB.",
    });
  }
  const connection = requireConnection(environmentId);
  if (connection.httpAuthorization?._tag !== "Dpop") return uploadOverHttp(connection, input);
  const base64 = bytesToBase64(new Uint8Array(await input.file.arrayBuffer()));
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

export async function listAllPages(
  fetchPage: (cursor: string | null) => Promise<ArtifactListResult>,
): Promise<ArtifactListResult> {
  const items: ArtifactSummary[] = [];
  let cursor: string | null = null;
  let totalCount = 0;
  do {
    const page: ArtifactListResult = await fetchPage(cursor);
    items.push(...page.items);
    totalCount = page.totalCount;
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { items, nextCursor: null, totalCount };
}

export function liveArtifactsClient(environmentId: EnvironmentId): ArtifactsClient {
  const absoluteUrl = (path: string) => {
    const connection = readPreparedConnection(environmentId);
    return connection === null ? null : resolveAssetUrl(connection.httpBaseUrl, path);
  };
  return {
    list: (projectId) =>
      listAllPages((cursor) =>
        run(environmentId, "list", {
          projectId,
          limit: LIST_PAGE_SIZE,
          ...(cursor === null ? {} : { cursor }),
        }),
      ),
    get: (input) => run(environmentId, "get", input),
    history: (input) => run(environmentId, "history", input),
    deliveryUrl: async (input) => {
      const grant = await run(environmentId, "deliveryGrant", input);
      const url = absoluteUrl(grant.relativeUrl);
      if (url === null) {
        throw new ArtifactRequestError({
          code: "unavailable",
          message: "This environment is not connected.",
        });
      }
      return url;
    },
    create: (input) => run(environmentId, "create", input),
    update: (input) => run(environmentId, "update", input),
    move: (input) => run(environmentId, "move", input),
    delete: (input) => run(environmentId, "delete", input),
    restore: (input) => run(environmentId, "restore", input),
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
    fetchDirect: (path) => fetchDirect(environmentId, path),
    absoluteUrl,
  };
}

/** Every artifact event in the environment, followed across reconnects. */
export const liveArtifactEvents = (environmentId: EnvironmentId) =>
  followStreamInEnvironment(environmentId, subscribe(M.subscribe, {}));
