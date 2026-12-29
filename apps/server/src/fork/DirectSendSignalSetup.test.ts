// oxlint-disable effecttsgo/node-builtin-import -- serves a private Unix socket, and spoils files the setup checks.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { DirectSendObserver } from "./DirectSendSignal.ts";
import {
  connect,
  createThreads,
  elsewhere,
  makeLayer,
  recipient,
  source,
  until,
} from "./DirectSendSignal.testkit.ts";
import * as DirectSendSignalSetup from "./DirectSendSignalSetup.ts";

type Settings = Record<string, string>;
interface Home {
  readonly folder: string;
  readonly config: string;
  readonly key: string;
  readonly command: string;
}

/** A Limbase home whose service flags every message, and a server started with `settings`. */
const serverWith = Effect.fn(function* (settings: (home: Home) => Settings) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-signal-setup-" });
  const home: Home = {
    folder,
    config: `${folder}/config/membase.json`,
    key: `${folder}/config/dissatisfaction.key`,
    command: `${folder}/limbase`,
  };
  const socketPath = `${folder}/s.sock`;
  yield* fs.makeDirectory(`${folder}/config`);
  yield* fs.writeFileString(home.config, JSON.stringify({ socketPath }), { mode: 0o600 });
  yield* fs.writeFileString(home.key, "0f".repeat(32), { mode: 0o600 });
  yield* fs.writeFileString(home.command, "#!/bin/sh\n", { mode: 0o755 });
  const requests: Array<string> = [];
  yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          if (request.method === "GET") {
            const scope = { sourceThreadIds: [source], recipientThreadId: recipient };
            response.end(JSON.stringify(scope));
            return;
          }
          const { sourceThreadId, messageId, sentAt } = JSON.parse(body);
          const wake = { episodeId: "a".repeat(32), sourceThreadId, messageId, sentAt };
          response.end(JSON.stringify({ wake }));
        });
      });
      server.listen(socketPath, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const threads = yield* createThreads();
  const said: Array<string> = [];
  const context = yield* Layer.build(DirectSendSignalSetup.layer).pipe(
    Effect.provide(Logger.layer([Logger.make(({ message }) => void said.push(String(message)))])),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: settings(home) }),
    ),
  );
  const observe = yield* DirectSendObserver.pipe(Effect.provideContext(context));
  const web = yield* connect(observe, "web");
  const messagesOf = Effect.map(threads.getThreadProjection(recipient), ({ messages }) =>
    messages.map(({ text }) => text),
  );
  return { home, said, requests, web, messagesOf, sent: threads.getThreadProjection(source) };
});

const complete = ({ folder, command }: Home): Settings => ({
  [DirectSendSignalSetup.SETTINGS.home]: folder,
  [DirectSendSignalSetup.SETTINGS.recipient]: recipient,
  [DirectSendSignalSetup.SETTINGS.command]: command,
});

it.effect("delivers to the one thread it names, with a command for the home it names", () =>
  Effect.gen(function* () {
    const { home, requests, web, messagesOf } = yield* serverWith((home) => ({
      ...complete(home),
      MEMBASE_HOME: "/somewhere/else",
    }));
    yield* web.send("m1", "Still broken.");
    yield* until(() => requests.length === 2);
    yield* web.send("m2", "Still broken.");
    yield* until(() => requests.length === 4);
    const [notice, ...others] = yield* messagesOf;
    assert.isEmpty(others);
    const run = `MEMBASE_HOME=${home.folder} ${home.command} signal handled ${"a".repeat(32)}`;
    assert.include(notice, `\n${run} --thread ${source} --through m1\n`);
  }).pipe(Effect.provide(makeLayer())),
);

const without = (name: keyof typeof DirectSendSignalSetup.SETTINGS) => (home: Home) => {
  const { [DirectSendSignalSetup.SETTINGS[name]]: _, ...rest } = complete(home);
  return rest;
};
const but = (name: keyof typeof DirectSendSignalSetup.SETTINGS, value: string) => (home: Home) => ({
  ...complete(home),
  [DirectSendSignalSetup.SETTINGS[name]]: value,
});
const spoiled = (spoil: (home: Home) => void) => (home: Home) => {
  spoil(home);
  return complete(home);
};
const silent: ReadonlyArray<[string, (home: Home) => Settings]> = [
  ["nothing is set, whatever MEMBASE_HOME says", ({ folder }) => ({ MEMBASE_HOME: folder })],
  [
    "the home is not set, though MEMBASE_HOME is",
    (home) => ({ ...without("home")(home), MEMBASE_HOME: home.folder }),
  ],
  ["the recipient is not set", without("recipient")],
  ["the command is not set", without("command")],
  ["the home is relative", but("home", "limbase")],
  ["the home starts with ~", but("home", "~/limbase")],
  ["the home does not exist", but("home", "/nonexistent/limbase")],
  ["the recipient is no thread id", but("recipient", "thread; rm")],
  ["the command is a bare name", but("command", "limbase")],
  [
    "the command would not be one word in a shell",
    (home) => {
      const command = `${home.folder}/limbase;x y`;
      NodeFS.copyFileSync(home.command, command);
      return but("command", command)(home);
    },
  ],
  [
    "the home would not be one word in a shell",
    (home) => {
      const spaced = `${home.folder}/a b`;
      NodeFS.symlinkSync(home.folder, spaced);
      return but("home", spaced)(home);
    },
  ],
  ["the command does not exist", but("command", "/nonexistent/limbase")],
  ["the command cannot run", spoiled(({ command }) => NodeFS.chmodSync(command, 0o644))],
  ["others can change the command", spoiled(({ command }) => NodeFS.chmodSync(command, 0o777))],
  ["the config is missing", spoiled(({ config }) => NodeFS.rmSync(config))],
  ["the config is not JSON", spoiled(({ config }) => NodeFS.writeFileSync(config, "{"))],
  ["the config names no socket", spoiled(({ config }) => NodeFS.writeFileSync(config, "{}"))],
  ["the key is missing", spoiled(({ key }) => NodeFS.rmSync(key))],
  ["others can read the key", spoiled(({ key }) => NodeFS.chmodSync(key, 0o644))],
];
const ON = "fork.direct-send-signal.on";
it.effect.each(silent)("starts, takes messages and asks Limbase nothing when %s", ([, settings]) =>
  Effect.gen(function* () {
    const { said, requests, web, messagesOf, sent } = yield* serverWith(settings);
    assert.notInclude(said, ON);
    yield* web.send("m1", "Still broken.");
    yield* web.send("m2", "Still broken.");
    assert.lengthOf((yield* sent).messages, 2);
    assert.isEmpty(requests);
    assert.isEmpty(yield* messagesOf);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("says once why it is off, by setting name and never by value", () => {
  const saidWith = (settings: (home: Home) => Settings) =>
    Effect.map(serverWith(settings), ({ said }) => said).pipe(
      Effect.scoped,
      Effect.provide(makeLayer()),
    );
  return Effect.gen(function* () {
    assert.isEmpty(yield* saidWith(() => ({})));
    assert.deepEqual(yield* saidWith(without("recipient")), [
      "fork.direct-send-signal.off: T3CODE_LIMBASE_SIGNAL_RECIPIENT not set",
    ]);
    const unusable = yield* saidWith(spoiled(({ key }) => NodeFS.rmSync(key)));
    assert.lengthOf(unusable, 1);
    assert.include(unusable[0], "fork.direct-send-signal.off");
    assert.notInclude(unusable[0], "/");
    assert.deepEqual(yield* saidWith(complete), [ON]);
  });
});

it.effect("submits nothing when Limbase names another recipient", () =>
  Effect.gen(function* () {
    const { requests, web, messagesOf } = yield* serverWith(but("recipient", elsewhere));
    yield* web.send("m1", "Still broken.");
    yield* until(() => requests.length === 1);
    yield* web.send("m2", "Still broken.");
    yield* until(() => requests.length === 2);
    assert.deepEqual(new Set(requests), new Set(["GET /dissatisfaction/scope"]));
    assert.isEmpty(yield* messagesOf);
  }).pipe(Effect.provide(makeLayer())),
);
