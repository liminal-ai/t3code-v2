/**
 * `t3 thread export-manifest`, `limbase-bind` and `limbase-unbind` (LH-336). Each signs in to the
 * running server as its owner, for one request, and posts to the route in `LimbaseMigrationRoute`.
 * The server does the reading and the writing; nothing here opens its database.
 */
import { AuthEnvironmentMaintainScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { BindingResult, LIMBASE_MIGRATION_ROUTE_PREFIX, LimbaseIds } from "./LimbaseMigration.ts";

export class LimbaseMigrationCliError extends Schema.TaggedError<LimbaseMigrationCliError>()(
  "LimbaseMigrationCliError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const isCliError = Schema.is(LimbaseMigrationCliError);

const fail = (detail: string) => Effect.fail(new LimbaseMigrationCliError({ detail }));

/** Refusals print as one line on stderr, not as a logged stack trace. */
const reportErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) => (isCliError(error) ? Console.error(error.message) : Effect.void)),
  );

const ErrorBody = Schema.Struct({ error: Schema.String, code: Schema.optional(Schema.String) });
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));
const decodeBindingResult = Schema.decodeUnknownEffect(Schema.fromJsonString(BindingResult));

/**
 * Posts `body` to the route as the server's owner: a session that holds `environment:maintain`,
 * issued for this request and revoked after it.
 */
const sendAsOwner = Effect.fn("LimbaseMigrationCli.send")(function* (
  flags: { readonly baseDir: Option.Option<string> },
  name: "manifest" | "bind" | "unbind" | "ids",
  body: Readonly<Record<string, unknown>>,
  quietLogs = false,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs });
  const minimumLogLevel = quietLogs ? "Error" : config.logLevel;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
  );
  if (Option.isNone(runtimeState)) {
    return yield* fail(
      `No running T3 Code server uses ${config.baseDir}. Start T3 Code, then retry.`,
    );
  }
  const origin = runtimeState.value.origin;
  const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
        label: "t3 thread limbase cli",
      }),
      (session) =>
        environmentAuth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(
      new URL(`${LIMBASE_MIGRATION_ROUTE_PREFIX}/${name}`, origin),
    ).pipe(
      HttpClientRequest.bearerToken(issued.token),
      HttpClientRequest.bodyJsonUnsafe(body),
      client.execute,
      Effect.mapError(
        (cause) =>
          new LimbaseMigrationCliError({
            detail: `Could not reach the T3 Code server at ${origin}. ${cause.message}`,
          }),
      ),
    );
    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new LimbaseMigrationCliError({
            detail: `The server answered ${response.status}, but its answer was cut off. ${cause.message}`,
          }),
      ),
    );
    return { status: response.status, text };
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      Layer.mergeAll(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        ),
        FetchHttpClient.layer,
      ),
    ),
  );
});

const refusal = (status: number, text: string) =>
  fail(
    Option.match(decodeErrorBody(text), {
      onSome: (error) => (error.code === undefined ? error.error : `${error.code}: ${error.error}`),
      onNone: () => `The server answered ${status}: ${text.slice(0, 500)}`,
    }),
  );

const isOk = (status: number) => status >= 200 && status < 300;

const isRouteMissingOnOlderServer = (status: number, text: string) => status === 404 && text === "";

const postAsOwner = (
  flags: { readonly baseDir: Option.Option<string> },
  name: "manifest" | "bind" | "unbind",
  body: Readonly<Record<string, unknown>>,
) =>
  sendAsOwner(flags, name, body).pipe(
    Effect.flatMap(({ status, text }) =>
      isOk(status) ? Effect.succeed(text) : refusal(status, text),
    ),
  );

const decodeLimbaseIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(LimbaseIds)),
);

const lookupFailure = (status: number, text: string) => {
  if (status === 401 || status === 403) {
    return `The server answered ${status}. The Limbase lookup needs owner access.`;
  }
  const reason = Option.match(decodeErrorBody(text), {
    onSome: (error) => error.error,
    onNone: () => text.slice(0, 500),
  });
  return reason === ""
    ? `The server answered ${status}.`
    : `The server answered ${status}: ${reason}`;
};

export const readLimbaseIds = Effect.fn("LimbaseMigrationCli.readLimbaseIds")(function* (
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  threadId: string,
) {
  return yield* sendAsOwner(flags, "ids", { threadId }, flags.json).pipe(
    Effect.flatMap(({ status, text }) => {
      if (isRouteMissingOnOlderServer(status, text)) return Effect.succeed(null);
      if (!isOk(status)) return fail(lookupFailure(status, text));
      return decodeLimbaseIds(text).pipe(
        Effect.mapError(
          (cause) =>
            new LimbaseMigrationCliError({
              detail:
                "The server sent an unexpected answer. Update the t3 CLI to match the server.",
              cause,
            }),
        ),
      );
    }),
    Effect.catch((error) =>
      Console.error(`Warning: Limbase lookup failed: ${error.message}`).pipe(
        Effect.as({ error: error.message }),
      ),
    ),
  );
});

const threadArgument = Argument.String("thread").pipe(Argument.withDescription("Thread id."));
const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);

const exportManifestCommand = Command.make("export-manifest", {
  ...projectLocationFlags,
  thread: threadArgument,
  out: Flag.String("out").pipe(
    Flag.withDescription(
      "Write the manifest to this new file instead of stdout. Refuses an existing file.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Print what `limbase migrate` needs to copy a thread: its native sessions and their files, the runs each holds, its handoffs and its last run. Refuses while a run is active or queued; changes nothing.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const manifest = yield* postAsOwner(flags, "manifest", { threadId: flags.thread.trim() });
      if (Option.isNone(flags.out)) return yield* Console.log(manifest);
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const out = path.resolve(flags.out.value);
      yield* fileSystem
        .writeFileString(out, `${manifest}\n`, { flag: "wx", mode: 0o600 })
        .pipe(
          Effect.mapError(
            (cause) =>
              new LimbaseMigrationCliError({ detail: `Could not write ${out}: ${cause.message}` }),
          ),
        );
      yield* Console.error(`Wrote ${out}`);
    }).pipe(reportErrors),
  ),
);

const printBinding = Effect.fn("LimbaseMigrationCli.printBinding")(function* (
  text: string,
  json: boolean,
  verb: string,
) {
  if (json) return yield* Console.log(text);
  const result = yield* decodeBindingResult(text).pipe(
    Effect.mapError(
      (cause) =>
        new LimbaseMigrationCliError({
          detail: "The server sent an unexpected answer. Update the t3 CLI to match the server.",
          cause,
        }),
    ),
  );
  yield* Console.log(
    `${verb} ${result.threadId}: provider thread ${result.activeProviderThreadId ?? "(none)"} on ${result.providerInstanceId}.`,
  );
  if (result.limbaseRuns !== undefined) {
    const { from, to } = result.limbaseRuns;
    yield* Console.error(
      `Run${from === to ? ` ${from}` : `s ${from}-${to}`} ran on Limbase. The original session has not seen ${from === to ? "it" : "them"}.`,
    );
  }
});

const sessionFlag = (flags: {
  readonly driver: "claudeAgent" | "pi";
  readonly sessionId: Option.Option<string>;
  readonly sessionFile: Option.Option<string>;
}): string | { readonly refusal: string } => {
  if (Option.isSome(flags.sessionFile) && flags.driver !== "pi") {
    return { refusal: "--session-file needs --driver pi. Pass --session-id for Claude." };
  }
  if (Option.isSome(flags.sessionFile) && Option.isSome(flags.sessionId)) {
    return { refusal: "Pass --session-file or --session-id, not both." };
  }
  const session =
    Option.getOrUndefined(flags.sessionFile) ?? Option.getOrUndefined(flags.sessionId);
  if (session === undefined) {
    return {
      refusal: flags.driver === "pi" ? "Pass --session-file." : "Pass --session-id.",
    };
  }
  return session;
};

const limbaseBindCommand = Command.make("limbase-bind", {
  ...projectLocationFlags,
  thread: threadArgument,
  limbaseThreadId: Flag.String("limbase-thread-id").pipe(
    Flag.withDescription("The Limbase thread the migration imported into."),
  ),
  driver: Flag.Literals("driver", ["claudeAgent", "pi"]).pipe(
    Flag.withDescription("The thread's driver. Defaults to claudeAgent."),
    Flag.withDefault("claudeAgent" as const),
  ),
  sessionId: Flag.String("session-id").pipe(
    Flag.withDescription(
      "A new Claude session id. The Limbase host writes this session's file at the first prompt. With --driver pi, the seeded Pi session file.",
    ),
    Flag.optional,
  ),
  sessionFile: Flag.String("session-file").pipe(
    Flag.withDescription(
      "With --driver pi: the Pi session file the migration seeded. Same as --session-id.",
    ),
    Flag.optional,
  ),
  ifLastRun: Flag.Int("if-last-run").pipe(
    Flag.withDescription(
      "The manifest's lastRunOrdinal. Refuses if the thread ran again since the export.",
    ),
  ),
  ifHistory: Flag.String("if-history").pipe(
    Flag.withDescription(
      "The manifest's historyDigest. Refuses if a run was edited or rolled back since the export.",
    ),
  ),
  provider: Flag.String("provider").pipe(
    Flag.withDescription(
      "The Limbase instance to run on. For Claude, needed only when more than one Claude instance has a Limbase home. For Pi, defaults to the thread's own instance.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Run a thread on its migrated copy in Limbase: adds a provider thread on the Limbase instance and makes it the active one. The original session and its row stay as they are.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.ifLastRun < 1) return yield* fail("--if-last-run must be 1 or more.");
      const session = sessionFlag(flags);
      if (typeof session !== "string") return yield* fail(session.refusal);
      const path = yield* Path.Path;
      const text = yield* postAsOwner(flags, "bind", {
        threadId: flags.thread.trim(),
        ...(flags.driver === "pi" ? { driver: "pi" } : {}),
        limbaseThreadId: flags.limbaseThreadId,
        sessionId: flags.driver === "pi" ? path.resolve(session) : session,
        ifLastRun: flags.ifLastRun,
        ifHistory: flags.ifHistory,
        ...(Option.isSome(flags.provider) ? { providerInstanceId: flags.provider.value } : {}),
      });
      yield* printBinding(text, flags.json, "Bound");
    }).pipe(reportErrors),
  ),
);

const limbaseUnbindCommand = Command.make("limbase-unbind", {
  ...projectLocationFlags,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Run a bound thread on the Claude session it had before `limbase-bind` again.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const text = yield* postAsOwner(flags, "unbind", { threadId: flags.thread.trim() });
      yield* printBinding(text, flags.json, "Unbound");
    }).pipe(reportErrors),
  ),
);

export const limbaseMigrationCommands = [
  exportManifestCommand,
  limbaseBindCommand,
  limbaseUnbindCommand,
] as const;
