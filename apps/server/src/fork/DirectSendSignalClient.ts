import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Undici from "undici";

import * as DirectSendSignal from "./DirectSendSignal.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Limbase's own private socket. A refusal reads as no answer worth using, which is not a retry. */
export const socketClient = Effect.fn("DirectSendSignalClient.socketClient")(function* (
  socketPath: string,
) {
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(() => new Undici.Agent({ connect: { socketPath } })),
    (agent) => Effect.promise(() => agent.destroy()),
  );
  const call = (method: "GET" | "POST", path: string, body?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await Undici.request(`http://limbase/dissatisfaction/${path}`, {
          dispatcher,
          method,
          signal,
          ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }),
        });
        const text = await response.body.text();
        return response.statusCode === 200 ? text : "";
      },
      catch: () => new DirectSendSignal.LimbaseUnavailable(),
    }).pipe(Effect.map((text) => Option.getOrUndefined(decodeJson(text))));
  const client: DirectSendSignal.SignalClient = {
    scope: call("GET", "scope"),
    submit: (send) => call("POST", "submit", JSON.stringify(send)),
  };
  return client;
});
