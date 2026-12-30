// oxlint-disable effecttsgo/node-builtin-import -- Effect's Crypto has no HMAC, and its FileSystem cannot refuse a link or check the file it opened.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { loadUndici } from "../outboundHttp.ts";
import * as DirectSendSignal from "./DirectSendSignal.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const SIGNATURE_HEADER = "x-limbase-signal-signature";

/** The key in `file`, or undefined unless it is this user's own private file in Limbase's format. */
export const readSigningKey = (file: string): Buffer | undefined => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = NodeFS.fstatSync(fd);
    const ownPrivate = stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
    if (!stat.isFile() || !ownPrivate || stat.size > 65) return undefined;
    const text = NodeFS.readFileSync(fd, "utf8");
    return /^[0-9a-f]{64}\n?$/.test(text) ? Buffer.from(text.trim(), "hex") : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
};

/**
 * Limbase's own private socket. A refusal reads as no answer worth using, which is not a retry.
 * Without a usable key every call fails, the opt-in list included, so no text is read either.
 */
export const socketClient = Effect.fn("DirectSendSignalClient.socketClient")(function* (options: {
  readonly socketPath: string;
  /** Limbase's `config/dissatisfaction.key`. It takes no submission unsigned by it. */
  readonly keyFile: string;
}) {
  const { socketPath, keyFile } = options;
  const signingKey = yield* Effect.sync(() => readSigningKey(keyFile));
  if (signingKey === undefined) {
    const off = Effect.fail(new DirectSendSignal.LimbaseUnavailable());
    return { scope: off, submit: () => off } satisfies DirectSendSignal.SignalClient;
  }
  const undici = loadUndici();
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(() => new undici.Agent({ connect: { socketPath } })),
    (agent) => Effect.promise(() => agent.destroy()),
  );
  const call = (method: "GET" | "POST", path: string, body?: Buffer) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await undici.request(`http://limbase/dissatisfaction/${path}`, {
          dispatcher,
          method,
          signal,
          ...(body === undefined
            ? {}
            : {
                body,
                headers: {
                  "content-type": "application/json",
                  [SIGNATURE_HEADER]: `v1=${NodeCrypto.createHmac("sha256", signingKey).update(body).digest("hex")}`,
                },
              }),
        });
        const text = await response.body.text();
        return response.statusCode === 200 ? text : "";
      },
      catch: () => new DirectSendSignal.LimbaseUnavailable(),
    }).pipe(Effect.map((text) => Option.getOrUndefined(decodeJson(text))));
  const client: DirectSendSignal.SignalClient = {
    scope: call("GET", "scope"),
    submit: (send) => call("POST", "submit", Buffer.from(JSON.stringify(send))),
  };
  return client;
});
