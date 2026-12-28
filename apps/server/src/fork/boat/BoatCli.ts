/**
 * Runs Fleet's `lim-boat`, the only Boat client T3 uses: it holds the API key, decides which repos
 * may go, and syncs. T3 passes a working directory and the thread as the box's owner, and reads
 * back one line of JSON, an exit code and the notes on stderr.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BoatError,
  boatErrorReason,
  type BoatProjectPreflight,
  BoatStatus,
  BoatTemplate,
} from "@t3tools/contracts/fork/boat";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable } from "@t3tools/shared/shell";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../../processRunner.ts";

const READ_TIMEOUT = "60 seconds";
// A first start sends the repo's whole history, then runs the template's setup.
const SYNC_TIMEOUT = "10 minutes";
const ERROR_MAX_LENGTH = 4_000;
// `lim-boat` from before templates existed refuses the command as an unknown argument.
const USAGE_EXIT_CODE = 2;

/** The thread's checkout, and the thread that owns its box. */
export interface BoatCheckout {
  readonly worktreePath: string;
  readonly threadId: ThreadId;
}

export class BoatCli extends Context.Service<
  BoatCli,
  {
    /** Where the CLI and the `boat` skill are, as the agent is told to use them. */
    readonly paths: Effect.Effect<{ readonly bin: string; readonly skill: string }>;
    /** Whether this machine has `lim-boat`. Runs nothing. */
    readonly installed: Effect.Effect<boolean>;
    /** The project's templates, read from its main checkout: starts no box and sends nothing. */
    readonly preflight: (workspaceRoot: string) => Effect.Effect<BoatProjectPreflight, BoatError>;
    readonly status: (checkout: BoatCheckout) => Effect.Effect<BoatStatus, BoatError>;
    /** Creates, wakes or reconnects to the checkout's box. `templateId` is for its first start only. */
    readonly start: (
      checkout: BoatCheckout,
      options: {
        readonly templateId?: string | undefined;
        readonly onNote?: ((line: string) => Effect.Effect<void>) | undefined;
      },
    ) => Effect.Effect<BoatStatus, BoatError>;
    /** Each returns what `lim-boat` said it did. */
    readonly extend: (checkout: BoatCheckout, hours: number) => Effect.Effect<string, BoatError>;
    readonly back: (checkout: BoatCheckout) => Effect.Effect<string, BoatError>;
    /** Returns the box's results like `back`, then stops it with its disk kept. Never deletes it. */
    readonly finish: (checkout: BoatCheckout) => Effect.Effect<string, BoatError>;
  }
>()("t3/fork/boat/BoatCli") {}

const decodeStatus = Schema.decodeEffect(Schema.fromJsonString(BoatStatus));
const decodeTemplates = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        templates: Schema.Array(BoatTemplate),
        refused: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
      // An early build printed the bare list.
      Schema.Array(BoatTemplate),
    ]),
  ),
);

const lastLine = (text: string) => text.trimEnd().split("\n").at(-1) ?? "";

/** `lim-boat` ends a failure with `lim-boat: <why and what next>`, after its progress notes. */
export const boatFailureReason = (stderr: string): string =>
  stderr.slice(Math.max(0, stderr.search(/^lim-boat: /m))).trim();

// What to do next comes last.
const clamp = (text: string) =>
  text.length > ERROR_MAX_LENGTH ? `…${text.slice(-ERROR_MAX_LENGTH)}` : text;

/**
 * The exit code tells a refusal of this repo from a full account or a clash, whatever the words. It
 * gets its own line after several, because the last is often a command to copy.
 */
const withExitCode = (said: string, exitCode: number) =>
  new RegExp(`\\bexit(?: code)? ${exitCode}\\b`, "i").test(said)
    ? said
    : `${said}${said.includes("\n") ? "\n" : " "}(exit ${exitCode})`;

/** A project's folder is a main checkout, which only its new linked worktree gets past. */
const refusesOnlyTheMainCheckout = (refused: string) =>
  /main checkout|linked worktree/i.test(refused) && !/not approved/i.test(refused);

const projectRefusal = (refused: string | null | undefined) =>
  refused == null || refusesOnlyTheMainCheckout(refused) ? null : refused;

/** Runs a process and hands each stderr line on as it is written, all of them before it returns. */
const withLines = Effect.fnUntraced(function* <A, E, R>(
  onLine: (line: string) => Effect.Effect<void>,
  run: (onChunk: (chunk: Uint8Array) => void) => Effect.Effect<A, E, R>,
) {
  const chunks = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const reader = yield* Stream.fromQueue(chunks).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ""),
    Stream.runForEach(onLine),
    Effect.forkChild,
  );
  const exit = yield* run((chunk) => void Queue.offerUnsafe(chunks, chunk)).pipe(
    Effect.ensuring(Queue.end(chunks)),
    Effect.exit,
  );
  yield* Fiber.await(reader);
  return yield* exit;
});

const make = Effect.gen(function* () {
  const processes = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;

  const exists = (file: string) => fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
  const fleet = (...parts: ReadonlyArray<string>) => path.join(home, "lim-v2", ...parts);

  const findBin = Effect.gen(function* () {
    const override = environment.T3CODE_LIM_BOAT_BIN?.trim();
    if (override) return override;
    const checkout = fleet("bin", "lim-boat");
    return (yield* exists(checkout)) ? checkout : "lim-boat";
  });
  const findSkill = Effect.gen(function* () {
    const override = environment.T3CODE_BOAT_SKILL_PATH?.trim();
    if (override) return override;
    const checkout = fleet("skills", "boat", "SKILL.md");
    return (yield* exists(checkout))
      ? checkout
      : path.join(home, ".agents", "skills", "boat", "SKILL.md");
  });

  const run = Effect.fn("BoatCli.run")(function* (input: {
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly threadId?: ThreadId;
    readonly timeout: Duration.Input;
    readonly onNote?: ((line: string) => Effect.Effect<void>) | undefined;
  }) {
    const bin = yield* findBin;
    yield* Effect.annotateCurrentSpan("boat.command", input.args[0] ?? "");
    const spawn = (onStderrChunk?: (chunk: Uint8Array) => void) =>
      processes.run({
        command: bin,
        args: input.args,
        cwd: input.cwd,
        timeout: input.timeout,
        outputMode: "truncate",
        env:
          input.threadId === undefined
            ? {}
            : { LIM_BOAT_OWNER: input.threadId, T3CODE_THREAD_ID: input.threadId },
        onStderrChunk,
      });
    return yield* (input.onNote === undefined ? spawn() : withLines(input.onNote, spawn)).pipe(
      Effect.mapError((cause) => {
        switch (cause._tag) {
          case "ProcessTimeoutError":
            return new BoatError({
              reason: "timed-out",
              message: `lim-boat ${input.args[0]} did not end in time, so T3 stopped it.`,
              exitCode: null,
            });
          case "ProcessSpawnError":
            return new BoatError({
              reason: "not-installed",
              message: `This machine cannot run lim-boat (${bin}), so it is not set up for Boat.`,
              exitCode: null,
            });
          default:
            return new BoatError({ reason: "failed", message: cause.message, exitCode: null });
        }
      }),
    );
  });

  const checked = Effect.fnUntraced(function* (input: Parameters<typeof run>[0]) {
    const output = yield* run(input);
    if (output.code === 0) return output;
    const exitCode = output.code ?? -1;
    // Notes can name what the refusal is about, such as files, so only shown ones are left out.
    const said =
      input.onNote === undefined ? output.stderr.trim() : boatFailureReason(output.stderr);
    return yield* new BoatError({
      reason: boatErrorReason(exitCode),
      message: withExitCode(clamp(said) || `lim-boat ${input.args[0]} failed`, exitCode),
      exitCode,
    });
  });

  const unreadable = (command: string) => (cause: Schema.SchemaError) =>
    new BoatError({
      reason: "unreadable-output",
      message: `T3 could not read what lim-boat ${command} printed: ${cause.message}`,
      exitCode: null,
    });

  const readStatus = (cwd: string, threadId?: ThreadId) =>
    checked({
      args: ["status"],
      cwd,
      timeout: READ_TIMEOUT,
      ...(threadId === undefined ? {} : { threadId }),
    }).pipe(
      Effect.flatMap((output) =>
        decodeStatus(lastLine(output.stdout)).pipe(Effect.mapError(unreadable("status"))),
      ),
    );

  const preflight: BoatCli["Service"]["preflight"] = Effect.fn("BoatCli.preflight")(
    function* (workspaceRoot) {
      const listed = yield* checked({
        args: ["templates"],
        cwd: workspaceRoot,
        timeout: READ_TIMEOUT,
      }).pipe(Effect.result);
      if (listed._tag === "Failure") {
        const { failure } = listed;
        if (failure.exitCode !== USAGE_EXIT_CODE) {
          if (failure.reason !== "not-allowed") return yield* failure;
          return { refused: projectRefusal(failure.message), templates: [] };
        }
        const status = yield* readStatus(workspaceRoot);
        return { refused: projectRefusal(status.refused), templates: [] };
      }
      const parsed = yield* decodeTemplates(lastLine(listed.success.stdout)).pipe(
        Effect.mapError(unreadable("templates")),
      );
      return "templates" in parsed
        ? { refused: projectRefusal(parsed.refused), templates: parsed.templates }
        : { refused: null, templates: parsed };
    },
  );

  const act = (checkout: BoatCheckout, args: ReadonlyArray<string>, timeout: Duration.Input) =>
    checked({
      args,
      cwd: checkout.worktreePath,
      threadId: checkout.threadId,
      timeout,
    }).pipe(Effect.map((output) => output.stderr.trim()));

  return BoatCli.of({
    paths: Effect.all({ bin: findBin, skill: findSkill }),
    installed: findBin.pipe(
      Effect.flatMap((bin) => isCommandAvailable(bin, { env: environment })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
    preflight,
    status: Effect.fn("BoatCli.status")((checkout) =>
      readStatus(checkout.worktreePath, checkout.threadId),
    ),
    start: Effect.fn("BoatCli.start")(function* (checkout, { templateId, onNote }) {
      const output = yield* checked({
        args: ["start", ...(templateId === undefined ? [] : ["--template", templateId])],
        cwd: checkout.worktreePath,
        threadId: checkout.threadId,
        timeout: SYNC_TIMEOUT,
        onNote,
      });
      return yield* decodeStatus(lastLine(output.stdout)).pipe(
        Effect.mapError(unreadable("start")),
      );
    }),
    extend: Effect.fn("BoatCli.extend")((checkout, hours) =>
      act(checkout, ["extend", "--hours", String(hours)], READ_TIMEOUT),
    ),
    back: Effect.fn("BoatCli.back")((checkout) => act(checkout, ["back"], SYNC_TIMEOUT)),
    finish: Effect.fn("BoatCli.finish")((checkout) => act(checkout, ["finish"], SYNC_TIMEOUT)),
  });
});

export const layer = Layer.effect(BoatCli, make);
