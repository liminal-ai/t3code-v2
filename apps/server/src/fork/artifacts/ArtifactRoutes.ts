/**
 * The artifact HTTP surface. Direct links need a session and redirect documents to a delivery
 * grant; grant URLs need no session, so they answer only for what the signed grant names, under
 * a sandbox policy that gives documents an opaque origin.
 */
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  ArtifactError,
  type ArtifactActor,
  type ArtifactErrorCode,
} from "@t3tools/contracts/fork/artifacts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../../auth/http.ts";
import { downloadContentDisposition } from "../../http.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { requestUrl } from "../../requestUrl.ts";
import {
  ARTIFACT_DIRECT_ROUTE_PREFIX,
  ARTIFACT_SERVE_ROUTE_PREFIX,
  ARTIFACT_UPLOAD_ROUTE_PREFIX,
  ArtifactDelivery,
  decodeDeliverySubpath,
  deliveryMimeType,
  type ArtifactDeliveryFile,
} from "./ArtifactDelivery.ts";
import { ArtifactService } from "./ArtifactService.ts";

// Opaque origin blocks cookies, storage and API access while allowing scripts.
const DOCUMENT_CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
const XML_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const DOWNLOAD_CSP = "default-src 'none'; sandbox";
const REVISION_PATTERN = /^[0-9a-f]{7,40}$/;
const UPLOAD_ACTOR: ArtifactActor = { kind: "user", label: "User" };

// Sandboxed documents have the origin "null"; their module scripts and fetches are CORS requests.
const GRANT_CORS = { "access-control-allow-origin": "*" };
const GRANT_PREFLIGHT_HEADERS = {
  ...GRANT_CORS,
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range, If-None-Match",
  "access-control-max-age": "600",
};
// Signed URLs carry their bearer token in the path; spans and request logs record it as REDACTED.
const SIGNED_URL_ROUTE_OPTIONS = { redactedParams: ["*"] };

const ERROR_STATUS: Record<ArtifactErrorCode, number> = {
  not_found: 404,
  invalid_path: 400,
  invalid_input: 400,
  already_exists: 409,
  revision_conflict: 409,
  attachment_invalid: 400,
  zip_invalid: 400,
  remote_error: 502,
  storage_error: 500,
};

const isArtifactError = Schema.is(ArtifactError);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeThreadId = Schema.decodeUnknownOption(ThreadId);

const jsonError = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: message },
    { status, headers: { "cache-control": "no-store" } },
  );

const authenticate = Effect.fnUntraced(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
        EnvironmentAuth.serverAuthCredentialFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
});

/** Auth errors answer as the environment API does; artifact errors by their code; the rest 500. */
const failureResponse = Effect.fn("ArtifactRoutes.failureResponse")(function* (error: unknown) {
  if (HttpServerRespondable.isRespondable(error)) {
    return yield* HttpServerRespondable.toResponse(error);
  }
  if (isArtifactError(error)) return jsonError(ERROR_STATUS[error.code], error.message);
  return yield* failEnvironmentInternal("internal_error", error).pipe(
    Effect.catch((internal) => HttpServerRespondable.toResponse(internal)),
  );
});

const bytesResponse = (
  method: string,
  bytes: Uint8Array,
  headers: Record<string, string>,
  status = 200,
) =>
  method === "HEAD"
    ? HttpServerResponse.stream(Stream.empty, {
        status,
        headers,
        contentLength: bytes.byteLength,
      })
    : HttpServerResponse.uint8Array(bytes, { status, headers });

const downloadHeaders = (fileName: string, contentType: string) => ({
  "content-type": contentType,
  "content-disposition": downloadContentDisposition(fileName),
  "content-security-policy": DOWNLOAD_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "private, no-store",
});

// Proxies may strip the disposition, so a document type never travels with a download.
const safeDownloadType = (file: ArtifactDeliveryFile) =>
  file.isHtml || file.isXmlOrSvg ? "application/octet-stream" : file.mimeType;

const inlineHeaders = (file: ArtifactDeliveryFile, cacheControl: string) => ({
  "content-type": file.mimeType,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": cacheControl,
  ...(file.isXmlOrSvg ? { "content-security-policy": XML_CSP } : {}),
});

const SCRIPT_OR_STYLE_TYPES = new Set([
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "text/css",
]);

// T3's own origin never answers with runnable script or style outside a sandbox.
const directInlineHeaders = (file: ArtifactDeliveryFile) => {
  const essence = file.mimeType.split(";", 1)[0] ?? file.mimeType;
  return SCRIPT_OR_STYLE_TYPES.has(essence)
    ? { ...inlineHeaders(file, "private, no-cache"), "content-security-policy": DOWNLOAD_CSP }
    : inlineHeaders(file, "private, no-cache");
};

const grantHeaders = (file: ArtifactDeliveryFile): Record<string, string> => {
  if (file.download) {
    return { ...downloadHeaders(file.fileName, safeDownloadType(file)), ...GRANT_CORS };
  }
  if (file.isHtml) {
    return {
      ...inlineHeaders(file, "private, no-store"),
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": DOCUMENT_CSP,
      ...GRANT_CORS,
    };
  }
  return { ...inlineHeaders(file, "private, no-store"), ...GRANT_CORS };
};

const parseDirectPath = (pathname: string) => {
  const rest = pathname.slice(ARTIFACT_DIRECT_ROUTE_PREFIX.length + 1);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  let rawProjectId: string;
  try {
    rawProjectId = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return null;
  }
  const projectId = decodeProjectId(rawProjectId);
  // A site is a folder, so its link may end in one slash.
  const path = decodeDeliverySubpath(rest.slice(slash + 1).replace(/\/$/, ""));
  return Option.isNone(projectId) || path === null ? null : { projectId: projectId.value, path };
};

const directRoute = HttpRouter.add(
  "GET",
  `${ARTIFACT_DIRECT_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    yield* authenticate(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return jsonError(400, "The URL is not valid.");
    const parsed = parseDirectPath(url.value.pathname);
    if (parsed === null) return jsonError(404, "No artifact has that path.");
    const params = url.value.searchParams;
    const revision = params.get("rev") ?? undefined;
    if (revision !== undefined && !REVISION_PATTERN.test(revision)) {
      return jsonError(400, "rev must be a commit id of 7 to 40 hex digits.");
    }
    const service = yield* ArtifactService;
    const delivery = yield* ArtifactDelivery;
    const target = yield* service.resolveArtifactTarget({
      projectId: parsed.projectId,
      path: parsed.path,
      artifactId: params.get("id") ?? undefined,
      revision,
    });

    if (params.get("download") === "1" || params.get("format") === "zip") {
      if (target.isSiteRoot) {
        const zip = yield* delivery.readSiteZip(target);
        return bytesResponse(
          request.method,
          zip.bytes,
          downloadHeaders(zip.fileName, "application/zip"),
        );
      }
      const file = yield* delivery.readTarget(target, { download: true });
      return bytesResponse(
        request.method,
        file.bytes,
        downloadHeaders(file.fileName, safeDownloadType(file)),
      );
    }
    if (deliveryMimeType(target.filePath).startsWith("text/html")) {
      const grant = yield* delivery.issueTargetGrant(target);
      return HttpServerResponse.redirect(grant.relativeUrl, {
        status: 302,
        headers: { "cache-control": "private, no-store", "referrer-policy": "no-referrer" },
      });
    }
    const file = yield* delivery.readTarget(target);
    return bytesResponse(request.method, file.bytes, directInlineHeaders(file));
  }).pipe(Effect.catch(failureResponse)),
);

const grantNotFound = () =>
  HttpServerResponse.text("Not Found", {
    status: 404,
    headers: { "cache-control": "private, no-store", ...GRANT_CORS },
  });

const serveRoute = HttpRouter.add(
  "GET",
  `${ARTIFACT_SERVE_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return grantNotFound();
    const rest = url.value.pathname.slice(ARTIFACT_SERVE_ROUTE_PREFIX.length + 1);
    const slash = rest.indexOf("/");
    if (slash <= 0) return grantNotFound();
    const delivery = yield* ArtifactDelivery;
    const file = yield* delivery.resolveGrantRequest(rest.slice(0, slash), rest.slice(slash + 1));
    if (file === null) return grantNotFound();
    return bytesResponse(request.method, file.bytes, grantHeaders(file));
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not serve an artifact delivery grant.", { cause: error }).pipe(
        Effect.as(
          HttpServerResponse.text("Internal Server Error", {
            status: 500,
            headers: { "cache-control": "private, no-store", ...GRANT_CORS },
          }),
        ),
      ),
    ),
  ),
  SIGNED_URL_ROUTE_OPTIONS,
);

const servePreflightRoute = HttpRouter.add(
  "OPTIONS",
  `${ARTIFACT_SERVE_ROUTE_PREFIX}/*`,
  Effect.succeed(HttpServerResponse.empty({ status: 204, headers: GRANT_PREFLIGHT_HEADERS })),
  SIGNED_URL_ROUTE_OPTIONS,
);

const isOn = (value: string | null) => value === "1" || value === "true";

const uploadRoute = HttpRouter.add(
  "POST",
  ARTIFACT_UPLOAD_ROUTE_PREFIX,
  Effect.gen(function* () {
    yield* authenticate(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return jsonError(400, "The URL is not valid.");
    const params = url.value.searchParams;
    const projectId = decodeProjectId(params.get("projectId"));
    if (Option.isNone(projectId)) return jsonError(400, "projectId is required.");
    const path = params.get("path")?.trim() ?? "";
    if (path.length === 0) return jsonError(400, "path is required.");
    const rawThreadId = params.get("threadId");
    const threadId = rawThreadId === null ? Option.none<ThreadId>() : decodeThreadId(rawThreadId);
    if (rawThreadId !== null && Option.isNone(threadId)) {
      return jsonError(400, "threadId is not a thread id.");
    }
    const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
    if (Option.isSome(threadId) && Option.isSome(threads)) {
      const thread = yield* threads.value.getThreadShell(threadId.value);
      if (thread === null || thread.deletedAt !== null || thread.projectId !== projectId.value) {
        return jsonError(400, "threadId does not belong to that project.");
      }
    }
    const actor: ArtifactActor = Option.match(threadId, {
      onNone: () => UPLOAD_ACTOR,
      onSome: (value) => ({ ...UPLOAD_ACTOR, threadId: value }),
    });
    const title = params.get("title") ?? undefined;
    const description = params.get("description") ?? undefined;

    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
      ),
    );
    const base64 = Buffer.from(body).toString("base64");
    const content = isOn(params.get("extractZip"))
      ? { siteZipBase64: base64 }
      : { content: base64, encoding: "base64" as const };

    const service = yield* ArtifactService;
    const created = yield* service
      .create({
        projectId: projectId.value,
        path,
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        ...content,
        actor,
      })
      .pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.code === "already_exists" && isOn(params.get("overwrite")),
          () => Effect.succeedNone,
        ),
      );
    if (Option.isSome(created)) {
      return HttpServerResponse.jsonUnsafe(created.value, {
        status: 201,
        headers: { "cache-control": "no-store" },
      });
    }
    const updated = yield* service.update({
      projectId: projectId.value,
      key: path,
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...content,
      actor,
    });
    return HttpServerResponse.jsonUnsafe(updated, { headers: { "cache-control": "no-store" } });
  }).pipe(Effect.catch(failureResponse)),
);

export const layer = Layer.mergeAll(directRoute, serveRoute, servePreflightRoute, uploadRoute);
