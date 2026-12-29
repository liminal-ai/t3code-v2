// oxlint-disable effecttsgo/node-builtin-import -- serves a private Unix socket for the client to reach.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { DirectSend } from "./DirectSendSignal.ts";
import { SIGNATURE_HEADER, socketClient } from "./DirectSendSignalClient.ts";

const send: DirectSend = {
  sourceThreadId: ThreadId.make("thread:source"),
  messageId: MessageId.make("m1"),
  sentAt: "2026-12-29T20:00:00.000Z",
  channel: "web",
  text: "Can I use it yet?",
};

// Limbase's own tests use the same key. It opens nothing.
const keyHex = Buffer.from("synthetic-test-key-opens-nothing").toString("hex");

const serve = Effect.fn(function* (listener: NodeHttp.RequestListener) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-signal-" });
  const socketPath = `${folder}/s.sock`;
  const keyFile = `${folder}/key`;
  yield* fs.writeFileString(keyFile, `${keyHex}\n`, { mode: 0o600 });
  yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer(listener);
      server.listen(socketPath, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  return { folder, socketPath, keyFile, client: yield* socketClient({ socketPath, keyFile }) };
});

it.effect("reads the scope and submits a send over the socket", () => {
  const got: Array<unknown> = [];
  return Effect.gen(function* () {
    const { client } = yield* serve((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        got.push([request.method, request.url, body === "" ? null : JSON.parse(body)]);
        response.end(JSON.stringify({ wake: null }));
      });
    });
    assert.deepEqual(yield* client.scope, { wake: null });
    assert.deepEqual(yield* client.submit(send), { wake: null });
    assert.deepEqual(got, [
      ["GET", "/dissatisfaction/scope", null],
      ["POST", "/dissatisfaction/submit", send],
    ]);
  }).pipe(Effect.provide(NodeServices.layer));
});

const outcomeOf = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.match(call, { onFailure: (error) => error._tag, onSuccess: () => "answered" });

it.effect("tells a refusal from a lost answer, because only a lost one is tried again", () =>
  Effect.gen(function* () {
    let answer: NodeHttp.RequestListener = (_, response) => response.writeHead(404).end("{}");
    const { client, keyFile } = yield* serve((request, response) => answer(request, response));
    assert.isUndefined(yield* client.submit(send));
    answer = (_, response) => response.end("not json");
    assert.isUndefined(yield* client.submit(send));
    answer = (request) => request.socket.destroy();
    assert.equal(yield* outcomeOf(client.submit(send)), "LimbaseUnavailable");
    const nobody = yield* socketClient({ socketPath: "/nonexistent/s.sock", keyFile });
    assert.equal(yield* outcomeOf(nobody.scope), "LimbaseUnavailable");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("signs the exact bytes it sends, and sends the same ones again", () => {
  const got: Array<readonly [string, unknown]> = [];
  return Effect.gen(function* () {
    const { client } = yield* serve((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        got.push([Buffer.concat(chunks).toString("utf8"), request.headers[SIGNATURE_HEADER]]);
        response.end(JSON.stringify({ wake: null }));
      });
    });
    const submission = client.submit({ ...send, text: "Schon wieder “kaputt” 🙃\nWhy?" });
    yield* submission;
    yield* submission;
    yield* client.submit({ ...send, channel: "mobile" });
    assert.deepEqual(got[0], [
      '{"sourceThreadId":"thread:source","messageId":"m1","sentAt":"2026-12-29T20:00:00.000Z","channel":"web","text":"Schon wieder “kaputt” 🙃\\nWhy?"}',
      "v1=5bedca6f4d7e100b24afc490c1cafbfaefef509aeedf049e881a82f66641d7bf",
    ]);
    assert.deepEqual(got[1], got[0]);
    assert.notEqual(got[2]![1], got[0]![1]);
  }).pipe(Effect.provide(NodeServices.layer));
});

const keyFiles: ReadonlyArray<[string, (file: string) => void]> = [
  ["is missing", (file) => NodeFS.rmSync(file)],
  ["is empty", (file) => NodeFS.writeFileSync(file, "")],
  ["is short", (file) => NodeFS.writeFileSync(file, keyHex.slice(2))],
  ["is long", (file) => NodeFS.writeFileSync(file, `${keyHex}00`)],
  ["is not in lowercase hex", (file) => NodeFS.writeFileSync(file, "G".repeat(64))],
  ["is readable by others", (file) => NodeFS.chmodSync(file, 0o644)],
  [
    "is a link",
    (file) => {
      NodeFS.renameSync(file, `${file}.real`);
      NodeFS.symlinkSync(`${file}.real`, file);
    },
  ],
  [
    "is a folder",
    (file) => {
      NodeFS.rmSync(file);
      NodeFS.mkdirSync(file, 0o700);
    },
  ],
];
it.effect.each(keyFiles)("asks Limbase nothing when the key file %s", ([, spoil]) =>
  Effect.gen(function* () {
    let requests = 0;
    const { socketPath, keyFile } = yield* serve((_, response) => {
      requests += 1;
      response.end("{}");
    });
    spoil(keyFile);
    const client = yield* socketClient({ socketPath, keyFile });
    assert.equal(yield* outcomeOf(client.scope), "LimbaseUnavailable");
    assert.equal(yield* outcomeOf(client.submit(send)), "LimbaseUnavailable");
    assert.equal(requests, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);
