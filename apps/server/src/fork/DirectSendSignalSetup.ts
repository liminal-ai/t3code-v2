// oxlint-disable effecttsgo/node-builtin-import -- checks the owner and mode of files that Effect's FileSystem does not report together.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DirectSendSignal from "./DirectSendSignal.ts";
import { readSigningKey, socketClient } from "./DirectSendSignalClient.ts";

/** All three or none. Nothing here falls back to a provider's home, `MEMBASE_HOME` or a default. */
export const SETTINGS = {
  home: "T3CODE_LIMBASE_SIGNAL_HOME",
  recipient: "T3CODE_LIMBASE_SIGNAL_RECIPIENT",
  command: "T3CODE_LIMBASE_SIGNAL_COMMAND",
} as const;

const decodeConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ socketPath: Schema.String })),
);

/** A whole path that a shell reads as one plain word, because the notice puts it in a command. */
const isPlainPath = (path: string) =>
  /^\/[\w.@+/-]+$/.test(path) && NodePath.normalize(path) === path;

/** A file this user or root owns and nobody else can change. */
const trustedStat = (path: string) => {
  const stat = NodeFS.statSync(path);
  const trusted = stat.uid === process.getuid?.() || stat.uid === 0;
  return stat.isFile() && trusted && (stat.mode & 0o022) === 0 ? stat : undefined;
};

/** What the settings lead to, or undefined when any of it is unusable. */
const readSetup = (given: { home: string; recipient: string; command: string }) => {
  try {
    const { home, recipient, command } = given;
    if (!DirectSendSignal.isPlainId(recipient)) return undefined;
    if (!isPlainPath(home) || !isPlainPath(command)) return undefined;
    if (((trustedStat(command)?.mode ?? 0) & 0o100) === 0) return undefined;
    const configFile = NodePath.join(home, "config", "membase.json");
    if ((trustedStat(configFile)?.size ?? Infinity) > 1_000_000) return undefined;
    const config = Option.getOrUndefined(decodeConfig(NodeFS.readFileSync(configFile, "utf8")));
    if (config === undefined || !NodePath.isAbsolute(config.socketPath)) return undefined;
    const keyFile = NodePath.join(home, "config", "dissatisfaction.key");
    if (readSigningKey(keyFile) === undefined) return undefined;
    return {
      socketPath: config.socketPath,
      keyFile,
      recipientThreadId: ThreadId.make(recipient),
      // The deployed wrapper keeps a MEMBASE_HOME it inherits, so the reader's must not decide.
      limbaseCommand: `MEMBASE_HOME=${home} ${command}`,
    };
  } catch {
    return undefined;
  }
};

const setting = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
  );

/** Installs the observer when the server's own environment sets it up. Never fails startup. */
export const layer = Layer.effect(
  DirectSendSignal.DirectSendObserver,
  Effect.gen(function* () {
    const off: DirectSendSignal.ObserveDirectSend = () => Effect.void;
    const given = yield* Effect.all({
      home: setting(SETTINGS.home),
      recipient: setting(SETTINGS.recipient),
      command: setting(SETTINGS.command),
    });
    if (Object.values(given).every((value) => value === "")) return off;
    const missing = (Object.keys(SETTINGS) as Array<keyof typeof SETTINGS>).filter(
      (name) => given[name] === "",
    );
    const setup = yield* Effect.sync(() => readSetup(given));
    if (setup === undefined) {
      // Names only: the values say where the home is and whose thread is woken.
      yield* Effect.logWarning(
        missing.length === 0
          ? "fork.direct-send-signal.off: its settings do not lead to a usable Limbase home, signing key, thread and command"
          : `fork.direct-send-signal.off: ${missing.map((name) => SETTINGS[name]).join(" and ")} not set`,
      );
      return off;
    }
    const client = yield* socketClient(setup);
    const { observe } = yield* DirectSendSignal.make({ ...setup, client });
    yield* Effect.logInfo("fork.direct-send-signal.on");
    return observe;
  }),
);
