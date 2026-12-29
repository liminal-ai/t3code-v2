// oxlint-disable effecttsgo/node-builtin-import -- serves a private Unix socket for the client to reach.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { DirectSend } from "./DirectSendSignal.ts";
import { socketClient } from "./DirectSendSignalClient.ts";

const send: DirectSend = {
  sourceThreadId: ThreadId.make("thread:source"),
  messageId: MessageId.make("m1"),
  sentAt: "2026-12-29T20:00:00.000Z",
  channel: "web",
  text: "Can I use it yet?",
};

const serve = Effect.fn(function* (listener: NodeHttp.RequestListener) {
  const fs = yield* FileSystem.FileSystem;
  const socketPath = `${yield* fs.makeTempDirectoryScoped({ prefix: "t3-signal-" })}/s.sock`;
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
  return { socketPath, client: yield* socketClient(socketPath) };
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
    const { client } = yield* serve((request, response) => answer(request, response));
    assert.isUndefined(yield* client.submit(send));
    answer = (_, response) => response.end("not json");
    assert.isUndefined(yield* client.submit(send));
    answer = (request) => request.socket.destroy();
    assert.equal(yield* outcomeOf(client.submit(send)), "LimbaseUnavailable");
    const nobody = yield* socketClient("/nonexistent/s.sock");
    assert.equal(yield* outcomeOf(nobody.scope), "LimbaseUnavailable");
  }).pipe(Effect.provide(NodeServices.layer)),
);
