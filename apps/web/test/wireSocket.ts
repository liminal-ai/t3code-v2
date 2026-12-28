// The fake environment behind a WebSocket that speaks the app's own RPC frames, so a test runs the
// real connection and sees what crosses it: a closed subscription is an interrupted request here.
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";

import { answerRpc, ENVIRONMENT_ID, fakeDriver } from "./fakeEnvironment";

// The fake driver's own session, which every connection shares.
const { session } = Effect.runSync(
  Effect.scoped(
    fakeDriver.connect({
      target: new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "wire",
        httpBaseUrl: window.location.origin,
        wsBaseUrl: window.location.origin,
      }),
      profile: Option.none(),
      enabled: true,
    }),
  ),
);
const client = session.client as unknown as Record<string, (payload: never) => unknown>;

type ClientFrame =
  | { readonly _tag: "Ping" }
  | { readonly _tag: "Ack" | "Interrupt"; readonly requestId: string }
  | {
      readonly _tag: "Request";
      readonly id: string;
      readonly tag: string;
      readonly payload: never;
    };

const answer = (
  { id, tag, payload }: Extract<ClientFrame, { _tag: "Request" }>,
  send: (frame: unknown) => void,
): Effect.Effect<unknown, OrchestrationV2DispatchCommandError> => {
  const rpc = WsRpcGroup.requests.get(tag);
  if (rpc === undefined) return Effect.void;
  const reply = client[tag]!(payload);
  if (!RpcSchema.isStreamSchema(rpc.successSchema)) {
    return (reply as Effect.Effect<unknown, OrchestrationV2DispatchCommandError>).pipe(
      Effect.tap((value) =>
        Effect.sync(() => send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } })),
      ),
    );
  }
  const encode = Schema.encodeUnknownSync(
    Schema.toCodecJson(rpc.successSchema.success as Schema.Codec<unknown>),
  );
  return (reply as Stream.Stream<unknown, OrchestrationV2DispatchCommandError>).pipe(
    Stream.runForEach((value) =>
      Effect.sync(() => send({ _tag: "Chunk", requestId: id, values: [encode(value)] })),
    ),
  );
};

class WireSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  binaryType = "arraybuffer";
  readonly url: string;
  private readonly requests = new Map<string, Fiber.Fiber<unknown, unknown>>();

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string | Uint8Array) {
    const parsed: unknown = JSON.parse(
      typeof data === "string" ? data : new TextDecoder().decode(data),
    );
    for (const frame of (Array.isArray(parsed) ? parsed : [parsed]) as ClientFrame[]) {
      this.receive(frame);
    }
  }

  private receive(frame: ClientFrame) {
    // A socket never answers inside the call that sent the request.
    const reply = (message: unknown) =>
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
      });
    if (frame._tag === "Ping") return reply({ _tag: "Pong" });
    if (frame._tag === "Interrupt") {
      this.requests.get(frame.requestId)?.interruptUnsafe();
      return;
    }
    if (frame._tag !== "Request") return;
    const fiber = Effect.runFork(answer(frame, reply));
    this.requests.set(frame.id, fiber);
    fiber.addObserver((exit) => {
      this.requests.delete(frame.id);
      if (!Exit.isFailure(exit) || Exit.hasInterrupts(exit)) return;
      const cause = [{ _tag: "Die", defect: "refused" }];
      reply({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Failure", cause } });
    });
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const fiber of this.requests.values()) fiber.interruptUnsafe();
    this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: true }));
  }
}

/** Answers the page's own `/ws` from the fake environment for good. Other sockets stay real. */
export function serveFakeEnvironmentSocket(): void {
  // The real connection replaces a socket that leaves its probe unanswered.
  answerRpc(WS_METHODS.serverProbe, () => Effect.succeed({}));
  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct(target, args: ConstructorParameters<typeof WebSocket>) {
      const url = new URL(String(args[0]), window.location.href);
      return url.host === window.location.host && url.pathname === "/ws"
        ? new WireSocket(url)
        : new target(...args);
    },
  });
}
