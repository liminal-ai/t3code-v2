/**
 * The owner's route behind `t3 thread export-manifest`, `limbase-bind` and `limbase-unbind`. It
 * needs `environment:maintain`, which no MCP client session holds. Bind and unbind dispatch under
 * the thread's lock; the route checks first, so a refusal it can see records nothing.
 */
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2InternalCommand,
  OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { CODEX_ROLLOUT_ID_PATTERN } from "../project/AgentSessionScanner.ts";
import { resolveCodexSharedHomePath } from "../provider/Drivers/CodexHomeLayout.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LimbaseMigration from "./LimbaseMigration.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const PI_DRIVER = ProviderDriverKind.make("pi");

const NO_STORE = { "cache-control": "no-store" };
const refused = (message: string, status = 409, code?: string) =>
  HttpServerResponse.jsonUnsafe(
    code === undefined ? { error: message } : { error: message, code },
    { status, headers: NO_STORE },
  );
const ok = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE });

/** The caller must hold `environment:maintain`: the owner's devices and CLI, never an agent. */
const authenticateOwner = Effect.fnUntraced(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(AuthEnvironmentMaintainScope)) {
    return yield* failEnvironmentScopeRequired(AuthEnvironmentMaintainScope);
  }
});

const JSON_MAX_BODY_BYTES = 16 * 1024;

class BadRequest extends Schema.TaggedError<BadRequest>()("LimbaseMigrationBadRequest", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
const isBadRequest = Schema.is(BadRequest);

const readBody = Effect.fn("LimbaseMigration.readBody")(function* <S extends Schema.Top>(
  schema: S,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const json = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(JSON_MAX_BODY_BYTES)),
    Effect.mapError((cause) => new BadRequest({ detail: "The body is not JSON.", cause })),
  );
  return yield* Schema.decodeEffect(schema)(json).pipe(
    Effect.mapError((error) => new BadRequest({ detail: error.message })),
  );
});

const readProjection = Effect.fn("LimbaseMigration.readProjection")(function* (threadId: ThreadId) {
  const orchestrator = yield* OrchestratorV2;
  return yield* orchestrator.getThreadRecords(
    threadId,
    [
      "runs",
      "attempts",
      "runtimeRequests",
      "providerThreads",
      "contextHandoffs",
      "providerTurns",
      "turnItems",
    ],
    { turnItemTypes: ["error"] },
  );
});

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const threadCwd = Effect.fn("LimbaseMigration.threadCwd")(function* (
  thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const project = yield* projects.get(thread.projectId, { includeDeleted: true });
  return thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot ?? null;
});

/** The instance's settings, and its Claude settings when it is a Claude instance. */
const instanceSettings = Effect.fn("LimbaseMigration.instanceSettings")(function* (
  instanceId: string,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const all = yield* settings.getSettings;
  const entry = Object.hasOwn(all.providerInstances, instanceId)
    ? all.providerInstances[ProviderInstanceId.make(instanceId)]
    : undefined;
  return { entry, claude: Option.getOrUndefined(decodeClaudeSettings(entry?.config ?? {})) };
});

/** The Claude config folder an instance's sessions live under, as its driver resolves it. */
const claudeConfigDir = Effect.fn("LimbaseMigration.claudeConfigDir")(function* (
  instanceId: string,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const { entry, claude } = yield* instanceSettings(instanceId);
  const homePath = claude?.homePath.trim() ?? "";
  if (homePath.length > 0) return path.resolve(expandHomePath(homePath, home));
  const instanceDir = entry?.environment?.find(
    (variable) => variable.name === "CLAUDE_CONFIG_DIR",
  )?.value;
  const inherited =
    (typeof instanceDir === "string" ? instanceDir : hostEnvironment.CLAUDE_CONFIG_DIR)?.trim() ??
    "";
  return path.resolve(inherited.length > 0 ? inherited : path.join(home, ".claude"));
});

/** `<config>/projects/<cwd slug>/<session>.jsonl`, wherever the session's project folder is. */
const findSessionFile = Effect.fn("LimbaseMigration.findSessionFile")(function* (
  configDir: string,
  sessionId: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectsDir = path.join(configDir, "projects");
  const projects = yield* fileSystem
    .readDirectory(projectsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  for (const project of projects.toSorted()) {
    const candidate = path.join(projectsDir, project, `${sessionId}.jsonl`);
    if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return candidate;
    }
  }
  return null;
});

const codexHome = Effect.fn("LimbaseMigration.codexHome")(function* (instanceId: string) {
  const hostEnvironment = yield* HostProcess.Environment;
  const { entry } = yield* instanceSettings(instanceId);
  const config = Option.getOrUndefined(decodeCodexSettings(entry?.config ?? {}));
  if (config === undefined) return null;
  const configured = entry?.environment?.findLast(
    (variable) => variable.name === "CODEX_HOME",
  )?.value;
  return yield* resolveCodexSharedHomePath(
    config,
    typeof configured === "string" ? configured : hostEnvironment.CODEX_HOME,
  );
});

const ROLLOUT_FILE = /^rollout-.*\.jsonl(?:\.zst)?$/;

const decodeSessionMeta = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("session_meta"),
      payload: Schema.Struct({ id: Schema.String }),
    }),
  ),
);

const firstLine = Effect.fn("LimbaseMigration.firstLine")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stream(file).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
});

/**
 * Every rollout of Codex thread `threadId` under `sessions/` and `archived_sessions/`: those whose
 * name ends in its id, or, when none does, an uncompressed one whose `session_meta` names it.
 */
const findRolloutFiles = Effect.fn("LimbaseMigration.findRolloutFiles")(function* (
  home: string,
  threadId: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rollouts: Array<string> = [];
  for (const folder of ["sessions", "archived_sessions"]) {
    const root = path.join(home, folder);
    const entries = yield* fileSystem
      .readDirectory(root, { recursive: true })
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries) {
      if (ROLLOUT_FILE.test(path.basename(entry))) rollouts.push(path.join(root, entry));
    }
  }
  rollouts.sort();
  const id = threadId.toLowerCase();
  const named = rollouts.filter(
    (file) => CODEX_ROLLOUT_ID_PATTERN.exec(path.basename(file))?.[1]?.toLowerCase() === id,
  );
  if (named.length > 0) return named;
  const byMeta: Array<string> = [];
  for (const file of rollouts) {
    if (!file.endsWith(".jsonl")) continue;
    const line = yield* firstLine(file);
    const meta = line === undefined ? undefined : Option.getOrUndefined(decodeSessionMeta(line));
    if (meta?.payload.id.toLowerCase() === id) byMeta.push(file);
  }
  return byMeta;
});

export const AMBIGUOUS_CODEX_ROLLOUT = "ambiguous-codex-rollout";

export const exportManifest = Effect.fn("LimbaseMigration.exportManifest")(function* (
  threadId: ThreadId,
) {
  const projection = yield* readProjection(threadId);
  const refusal = LimbaseMigration.exportRefusal(projection);
  if (refusal !== undefined) return refused(refusal);
  const orchestrator = yield* OrchestratorV2;
  const cwd = yield* threadCwd(projection.thread);
  const targetRunIds = new Set(projection.contextHandoffs.map((handoff) => handoff.targetRunId));
  const messageIds = projection.runs
    .filter((run) => targetRunIds.has(run.id))
    .map((run) => run.userMessageId);
  const messages =
    messageIds.length === 0
      ? []
      : (yield* orchestrator.getThreadRecords(threadId, ["messages"], {
          messageIds,
          turnItemTypes: [],
        })).messages;
  const textByMessageId = new Map(messages.map((message) => [message.id, message.text]));
  const paths = new Map<string, string | null>();
  for (const providerThread of projection.providerThreads) {
    const isClaude = LimbaseMigration.isClaudeDriver(providerThread.driver);
    if (!isClaude && providerThread.driver !== CODEX_DRIVER) continue;
    const sessionIds = new Set<string>();
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    if (nativeId !== null && nativeId !== undefined) sessionIds.add(nativeId);
    for (const attempt of projection.attempts) {
      if (attempt.providerThreadId === providerThread.id && attempt.nativeThreadId !== undefined) {
        sessionIds.add(attempt.nativeThreadId);
      }
    }
    if (sessionIds.size === 0) continue;
    if (isClaude) {
      const configDir = yield* claudeConfigDir(providerThread.providerInstanceId);
      for (const id of sessionIds) {
        if (!paths.has(id)) paths.set(id, yield* findSessionFile(configDir, id));
      }
      continue;
    }
    const home = yield* codexHome(providerThread.providerInstanceId);
    if (home === null) continue;
    for (const id of sessionIds) {
      if (paths.has(id)) continue;
      const rollouts = yield* findRolloutFiles(home, id);
      // A rewind leaves the abandoned branch beside the live one; copying either could be wrong.
      if (rollouts.length > 1) {
        return refused(
          `Codex thread ${id} has more than one rollout: ${rollouts.join(", ")}. Export cannot tell which one is the live branch, so it copies neither.`,
          409,
          AMBIGUOUS_CODEX_ROLLOUT,
        );
      }
      paths.set(id, rollouts[0] ?? null);
    }
  }
  return ok(
    LimbaseMigration.buildManifest({
      projection,
      cwd,
      pathOf: (session) => paths.get(session.sessionId) ?? null,
      userTextOf: (run) => textByMessageId.get(run.userMessageId),
    }),
  );
});

/**
 * Why `sessionId` cannot start a bound row, or undefined when it is new. A provider row of any thread
 * that holds it, or for Claude its file in the instance's Claude home, means the next turn would
 * write into an existing session, such as the original one.
 */
const sessionInUse = Effect.fn("LimbaseMigration.sessionInUse")(function* (input: {
  readonly driver: LimbaseMigration.BindDriver;
  readonly sessionId: string;
  readonly providerThreadId: string;
  readonly providerInstanceId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const owners = yield* sql<{ readonly thread_id: string | null }>`
    SELECT thread_id FROM orchestration_v2_projection_provider_threads
    WHERE provider_thread_id = ${input.providerThreadId}
      OR json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${input.sessionId}
    UNION ALL
    SELECT thread_id FROM orchestration_v2_projection_run_attempts
    WHERE json_extract(payload_json, '$.nativeThreadId') = ${input.sessionId}
    LIMIT 1
  `;
  const owner = owners[0];
  const pass = input.driver === "pi" ? "Seed a new session file." : "Pass a new session id.";
  if (owner !== undefined) {
    return `Session ${input.sessionId} already belongs to thread ${owner.thread_id ?? "(none)"}. ${pass}`;
  }
  if (input.driver === "pi") return undefined;
  const file = yield* findSessionFile(
    yield* claudeConfigDir(input.providerInstanceId),
    input.sessionId,
  );
  return file === null
    ? undefined
    : `Session ${input.sessionId} already has a file at ${file}. ${pass}`;
});

/** The enabled Claude instances that run their threads on Limbase. */
const limbaseInstances = Effect.fn("LimbaseMigration.limbaseInstances")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const all = yield* settings.getSettings;
  return Object.entries(all.providerInstances).flatMap(([id, entry]) => {
    if (entry.driver !== CLAUDE_DRIVER || !resolveProviderInstanceEnabled(entry)) return [];
    const claude = Option.getOrUndefined(decodeClaudeSettings(entry.config ?? {}));
    return (claude?.limbaseHome?.trim() ?? "") === "" ? [] : [ProviderInstanceId.make(id)];
  });
});

const commandId = Effect.fn("LimbaseMigration.commandId")(function* (kind: string) {
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(`command:fork:limbase-${kind}:${yield* random.uuidV4()}`);
});

const dispatchBinding = Effect.fn("LimbaseMigration.dispatchBinding")(function* (
  command: Extract<
    OrchestrationV2InternalCommand,
    { readonly type: "thread.limbase.bind" | "thread.limbase.unbind" }
  >,
  limbaseRuns?: { readonly from: number; readonly to: number },
) {
  const orchestrator = yield* OrchestratorV2;
  const dispatched = yield* Effect.result(orchestrator.dispatch(command));
  if (Result.isFailure(dispatched)) {
    const error = dispatched.failure;
    // A refusal under the lock (a run that started after the route's own check) carries its reason.
    if (error._tag === "OrchestratorDispatchError" && typeof error.cause === "string") {
      return refused(error.cause);
    }
    return yield* error;
  }
  const { thread } = yield* orchestrator.getThreadRecords(command.threadId, [], {
    turnItemTypes: [],
  });
  return ok({
    threadId: thread.id,
    activeProviderThreadId: thread.activeProviderThreadId,
    providerInstanceId: thread.providerInstanceId,
    ...(limbaseRuns === undefined ? {} : { limbaseRuns }),
  });
});

/** The Claude instance with a Limbase home to bind to: the one asked for, or the only one. */
const claudeTarget = Effect.fn("LimbaseMigration.claudeTarget")(function* (
  body: typeof LimbaseMigration.BindRequest.Type,
) {
  const requested = body.providerInstanceId;
  const instances = yield* limbaseInstances();
  if (requested !== undefined && !instances.includes(requested)) {
    return Result.fail(
      `${requested} is not an enabled Claude instance with a Limbase home. Limbase instances: ${instances.join(", ") || "none"}.`,
    );
  }
  const providerInstanceId = requested ?? instances[0];
  if (providerInstanceId === undefined || (requested === undefined && instances.length > 1)) {
    return Result.fail(
      instances.length === 0
        ? "No enabled Claude instance has a Limbase home, so there is nothing to bind to."
        : `More than one Claude instance has a Limbase home (${instances.join(", ")}). Pass --provider.`,
    );
  }
  return Result.succeed({ providerInstanceId, sessionId: body.sessionId });
});

/** The real path of the regular file at `file`, or undefined when none is there. */
const canonicalSessionFile = Effect.fn("LimbaseMigration.canonicalSessionFile")(function* (
  file: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* Effect.option(fileSystem.realPath(path.resolve(file)));
  if (Option.isNone(canonical)) return undefined;
  const info = yield* Effect.option(fileSystem.stat(canonical.value));
  return Option.isSome(info) && info.value.type === "File" ? canonical.value : undefined;
});

/** The seeded file, canonical, on the instance asked for or else the active row's. */
const piTarget = Effect.fn("LimbaseMigration.piTarget")(function* (
  body: typeof LimbaseMigration.BindRequest.Type,
  projection: LimbaseMigration.MigrationProjection,
) {
  const sessionFile = yield* canonicalSessionFile(body.sessionId);
  if (sessionFile === undefined) {
    return Result.fail(`No session file at ${body.sessionId}. Seed it, then bind.`);
  }
  const active = projection.providerThreads.find(
    (row) => row.id === projection.thread.activeProviderThreadId,
  );
  return Result.succeed({
    providerInstanceId:
      body.providerInstanceId ?? active?.providerInstanceId ?? projection.thread.providerInstanceId,
    sessionId: sessionFile,
  });
});

const decodePiSessionHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("session"),
      version: Schema.Literal(3),
      id: Schema.NonEmptyString,
      timestamp: Schema.NonEmptyString,
      cwd: Schema.NonEmptyString,
    }),
  ),
);

/** Why the seeded Pi session cannot be bound on `providerInstanceId`, or undefined when it can. */
const piBindRefusal = Effect.fn("LimbaseMigration.piBindRefusal")(function* (input: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionFile: string;
  readonly thread: OrchestrationV2AppThread;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const settings = yield* ServerSettings.ServerSettingsService;
  const all = yield* settings.getSettings;
  const { entry } = yield* instanceSettings(input.providerInstanceId);
  if (entry?.driver !== PI_DRIVER || !resolveProviderInstanceEnabled(entry)) {
    return `${input.providerInstanceId} is not an enabled Pi instance.`;
  }
  const membaseHome = entry.environment?.findLast(
    (variable) => variable.name === "MEMBASE_HOME",
  )?.value;
  if (membaseHome === undefined || (typeof membaseHome === "string" && membaseHome.trim() === "")) {
    return `${input.providerInstanceId} sets no MEMBASE_HOME, so its turns would not reach Limbase. Pass a Pi instance that runs the Limbase host.`;
  }
  if (all.backgroundCompactionEnabled) {
    return "Background compaction is on, and it would compact the session the Limbase host owns. Turn it off, then bind.";
  }
  const cwd = yield* threadCwd(input.thread);
  if (cwd === null) return `Thread ${input.thread.id} has no worktree or project folder.`;
  const line = yield* firstLine(input.sessionFile);
  const header =
    line === undefined ? undefined : Option.getOrUndefined(decodePiSessionHeader(line));
  if (header === undefined) {
    return `${input.sessionFile} does not start with a version 3 Pi session header with an id, timestamp and cwd.`;
  }
  const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
  if (header.cwd !== cwd && header.cwd !== realCwd) {
    return `${input.sessionFile} names cwd ${header.cwd}, but the thread runs in ${cwd}, so Pi would fork it. Seed it with that cwd.`;
  }
  return undefined;
});

export const bind = Effect.fn("LimbaseMigration.bind")(function* (
  body: typeof LimbaseMigration.BindRequest.Type,
) {
  const driver = body.driver ?? "claudeAgent";
  const projection = yield* readProjection(body.threadId);
  const target = driver === "pi" ? yield* piTarget(body, projection) : yield* claudeTarget(body);
  if (Result.isFailure(target)) return refused(target.failure);
  const { providerInstanceId, sessionId } = target.success;
  const command = {
    type: "thread.limbase.bind" as const,
    commandId: yield* commandId("bind"),
    threadId: body.threadId,
    providerInstanceId,
    ...(body.driver === undefined ? {} : { driver: body.driver }),
    limbaseThreadId: body.limbaseThreadId,
    sessionId,
    ifLastRun: body.ifLastRun,
    ifHistory: body.ifHistory,
  };
  const providerThreadId = IdAllocator.derive.providerThread({
    driver: ProviderDriverKind.make(driver),
    nativeThreadId: sessionId,
  });
  const plan = LimbaseMigration.planBind({
    projection,
    command,
    providerThreadId,
    now: yield* DateTime.now,
  });
  if (Result.isFailure(plan)) return refused(plan.failure);
  if (driver === "pi") {
    const piRefusal = yield* piBindRefusal({
      providerInstanceId,
      sessionFile: sessionId,
      thread: projection.thread,
    });
    if (piRefusal !== undefined) return refused(piRefusal);
  }
  const inUse = yield* sessionInUse({ driver, sessionId, providerThreadId, providerInstanceId });
  if (inUse !== undefined) return refused(inUse);
  return yield* dispatchBinding(command);
});

const unbind = Effect.fn("LimbaseMigration.unbind")(function* (
  body: typeof LimbaseMigration.UnbindRequest.Type,
) {
  const plan = LimbaseMigration.planUnbind({
    projection: yield* readProjection(body.threadId),
    now: yield* DateTime.now,
  });
  if (Result.isFailure(plan)) return refused(plan.failure);
  return yield* dispatchBinding(
    {
      type: "thread.limbase.unbind",
      commandId: yield* commandId("unbind"),
      threadId: body.threadId,
    },
    plan.success.limbaseRuns,
  );
});

export const readLimbaseIds = Effect.fn("LimbaseMigration.readLimbaseIds")(function* (
  body: typeof LimbaseMigration.LimbaseIdsRequest.Type,
) {
  const orchestrator = yield* OrchestratorV2;
  const projection = yield* orchestrator.getThreadRecords(body.threadId, ["providerThreads"], {
    turnItemTypes: [],
  });
  return ok(LimbaseMigration.limbaseIds(projection));
});

const isThreadNotFound = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "cause" in error &&
  typeof error.cause === "object" &&
  error.cause !== null &&
  "_tag" in error.cause &&
  error.cause._tag === "ProjectionStoreThreadNotFoundError";

/** Answers a failure: auth errors as the environment API does, a bad body 400, the rest 500. */
const failureResponse = Effect.fn("LimbaseMigration.failureResponse")(function* (error: unknown) {
  if (HttpServerRespondable.isRespondable(error))
    return yield* HttpServerRespondable.toResponse(error);
  if (isBadRequest(error)) return refused(error.detail, 400);
  if (isThreadNotFound(error)) return refused("No thread has that id.", 404);
  return yield* failEnvironmentInternal("internal_error", error).pipe(
    Effect.catch((internal) => HttpServerRespondable.toResponse(internal)),
  );
});

const manifestRoute = HttpRouter.add(
  "POST",
  `${LimbaseMigration.LIMBASE_MIGRATION_ROUTE_PREFIX}/manifest`,
  authenticateOwner().pipe(
    Effect.andThen(readBody(LimbaseMigration.ManifestRequest)),
    Effect.flatMap((body) => exportManifest(body.threadId)),
    Effect.catch(failureResponse),
  ),
);

const bindRoute = HttpRouter.add(
  "POST",
  `${LimbaseMigration.LIMBASE_MIGRATION_ROUTE_PREFIX}/bind`,
  authenticateOwner().pipe(
    Effect.andThen(readBody(LimbaseMigration.BindRequest)),
    Effect.flatMap(bind),
    Effect.catch(failureResponse),
  ),
);

const unbindRoute = HttpRouter.add(
  "POST",
  `${LimbaseMigration.LIMBASE_MIGRATION_ROUTE_PREFIX}/unbind`,
  authenticateOwner().pipe(
    Effect.andThen(readBody(LimbaseMigration.UnbindRequest)),
    Effect.flatMap(unbind),
    Effect.catch(failureResponse),
  ),
);

const idsRoute = HttpRouter.add(
  "POST",
  `${LimbaseMigration.LIMBASE_MIGRATION_ROUTE_PREFIX}/ids`,
  authenticateOwner().pipe(
    Effect.andThen(readBody(LimbaseMigration.LimbaseIdsRequest)),
    Effect.flatMap(readLimbaseIds),
    Effect.catch(failureResponse),
  ),
);

export const layer = Layer.mergeAll(manifestRoute, bindRoute, unbindRoute, idsRoute);
