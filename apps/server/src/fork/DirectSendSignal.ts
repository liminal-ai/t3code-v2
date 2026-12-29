import {
  CommandId,
  IsoDateTime,
  MessageId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { holdsLikelySecret } from "./likelySecret.ts";

/**
 * Submits a message sent from an interactive client, on a thread Limbase has opted in, to
 * Limbase, which may answer with one wake for its one observer thread (LH-424). Nothing installs
 * this yet, so it is off everywhere.
 *
 * "Interactive client" is what the client says of itself. It does not prove a person typed.
 */

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export interface DirectSend {
  readonly sourceThreadId: ThreadId;
  readonly messageId: MessageId;
  /** ISO 8601, UTC. */
  readonly sentAt: string;
  readonly channel: "web" | "mobile";
  /** Only what the sender wrote, comments on quotes included. Never the quotes. */
  readonly text: string;
}

// These ids reach another agent's prompt and a command line in it, so they hold no spaces, line
// breaks or markup, and cannot start like a flag.
const PlainId = Schema.String.check(Schema.isPattern(/^\w[\w:%.~-]{0,1023}$/));
const isPlainId = Schema.is(PlainId);

/** The message that first crossed the threshold, frozen by Limbase under one episode id. */
export const Wake = Schema.Struct({
  episodeId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  sourceThreadId: PlainId.pipe(Schema.decodeTo(ThreadId)),
  messageId: PlainId.pipe(Schema.decodeTo(MessageId)),
  sentAt: IsoDateTime.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/)),
});
export type Wake = typeof Wake.Type;
const decodeReply = Schema.decodeUnknownEffect(Schema.Struct({ wake: Schema.NullOr(Wake) }));
const decodeScope = Schema.decodeUnknownEffect(
  Schema.Struct({
    sourceThreadIds: Schema.Array(PlainId.pipe(Schema.decodeTo(ThreadId))),
    recipientThreadId: Schema.NullOr(PlainId.pipe(Schema.decodeTo(ThreadId))),
  }),
);

/** No answer came, so Limbase may or may not have the request. Carries nothing of the request. */
export class LimbaseUnavailable extends Schema.TaggedError<LimbaseUnavailable>()(
  "LimbaseUnavailable",
  {},
) {}

export interface SignalClient {
  readonly scope: Effect.Effect<unknown, LimbaseUnavailable>;
  /**
   * One submission. Running it again sends the same bytes, and Limbase judges a `messageId` once.
   */
  readonly submit: (send: DirectSend) => Effect.Effect<unknown, LimbaseUnavailable>;
}

type Skipped =
  | "replayed"
  | "other-command"
  | "not-stated-interactive"
  | "special-send"
  | "no-new-message"
  | "too-long"
  | "no-own-text"
  | "likely-secret";

// Fields an ordinary composer send carries. Any other field a command sets, one upstream adds
// later included, marks a send that something other than the composer built.
const COMPOSER_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "commandId",
  "threadId",
  "messageId",
  "createdBy",
  "creationSource",
  "text",
  "context",
  "attachments",
  "titleSeed",
  "modelSelection",
  "freshContext",
  "deliveryIntent",
  "dispatchMode",
] satisfies ReadonlyArray<keyof MessageDispatch>);

const channelOf = (
  command: MessageDispatch,
  surface: unknown,
): DirectSend["channel"] | undefined => {
  if (command.createdBy !== "user") return undefined;
  // Clients that never name themselves also default to "web", so the socket must agree.
  if (command.creationSource === "web" && (surface === "web" || surface === "desktop")) {
    return "web";
  }
  return command.creationSource === "mobile" && surface === "mobile" ? "mobile" : undefined;
};

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|$(?![\s\S]))/gm;
const BLOCKQUOTE = /^[ \t]*>.*$/gm;
const withoutQuotedBlocks = (text: string) => text.replace(FENCED_CODE, "").replace(BLOCKQUOTE, "");

/**
 * What the sender wrote: comments stay, and quotes, context chips and pasted blocks go. Callers
 * cap `raw`, because this runs on the server's one thread.
 */
export const ownText = (raw: string): string => {
  const typed = replaceComposerContextReferences(
    withoutQuotedBlocks(
      stripAttachmentOnlyBootstrapPrompt(raw).replace(/^Ultrathink:\s*/i, ""),
      // A stray fence mark would make the chip reader parse the whole text as Markdown.
    ).replace(/`{3,}|~{3,}/g, ""),
    () => "",
  );
  let text = "";
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(typed)) {
    text += `${typed.slice(cursor, start)}\n${withoutQuotedBlocks(citation.comment ?? "")}\n`;
    cursor = end;
  }
  text += typed.slice(cursor);
  // A citation this build cannot read still carries its quote in the link.
  if (text.includes("t3-citation:")) return "";
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
};

// Raw text is longer than what its sender wrote, because a citation link holds its encoded quote.
const MAX_RAW_CHARS = 120_000;
/** Limbase judges nothing longer. */
const MAX_OWN_CHARS = 32_000;

interface AcceptedSend {
  readonly command: MessageDispatch;
  readonly channel: DirectSend["channel"];
  readonly createdAt: DateTime.Utc;
}

/** Whether a send may be offered at all, decided without reading its text. */
export const acceptSend = (
  command: OrchestrationV2Command,
  result: OrchestratorV2DispatchResult,
  surface: unknown,
): AcceptedSend | Skipped => {
  if (result.replayed) return "replayed";
  if (command.type !== "message.dispatch") return "other-command";
  const channel = channelOf(command, surface);
  if (channel === undefined) return "not-stated-interactive";
  const fields = Object.keys(command) as Array<keyof MessageDispatch>;
  if (
    fields.some((field) => !COMPOSER_FIELDS.has(field) && command[field] !== undefined) ||
    command.dispatchMode.type === "defer_start" ||
    command.context?.guest !== undefined
  ) {
    return "special-send";
  }
  // The same command can rewrite older queued messages, so only its own message counts.
  const message = result.storedEvents.flatMap(({ event }) =>
    event.type === "message.updated" && event.payload.id === command.messageId
      ? [event.payload]
      : [],
  )[0];
  if (message === undefined || !isPlainId(command.messageId)) return "no-new-message";
  return { command, channel, createdAt: message.createdAt };
};

/** Reads the text. Only for a thread Limbase has opted in. */
export const readSend = ({ command, channel, createdAt }: AcceptedSend): DirectSend | Skipped => {
  if (command.text.length > MAX_RAW_CHARS) return "too-long";
  if (isSlashCommand(command)) return "special-send";
  const text = ownText(command.text);
  if (text === "") return "no-own-text";
  if (text.length > MAX_OWN_CHARS) return "too-long";
  // The whole send stays here, because what is left around a secret can still hold part of it.
  if (holdsLikelySecret(text)) return "likely-secret";
  return {
    sourceThreadId: command.threadId,
    messageId: command.messageId,
    sentAt: DateTime.formatIso(createdAt),
    channel,
    text,
  };
};

export type ObserveDirectSend = (
  command: OrchestrationV2Command,
  result: OrchestratorV2DispatchResult,
  surface: unknown,
) => Effect.Effect<void>;

/** Called after each accepted client command. Off unless a server provides one. */
export const DirectSendObserver = Context.Reference<ObserveDirectSend>(
  "t3/fork/DirectSendSignal/DirectSendObserver",
  { defaultValue: () => () => Effect.void },
);

export interface Recipient {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}

const wakeText = ({ episodeId, sourceThreadId, messageId, sentAt }: Wake) =>
  `Automated notice from T3 Code. The user did not send this.

Limbase flagged a message in another thread as possible dissatisfaction with how the work is being handled. That is a reason to read it, not a finding.

Episode: ${episodeId}
Thread: ${sourceThreadId}
Message: ${messageId}
Sent: ${sentAt}

Read that message and what came before it first. Once you have dealt with it, or decided it needs nothing, run:

limbase signal handled ${episodeId} --thread ${sourceThreadId} --through ${messageId}

If you read later messages from the user in that thread, give the last one's id to --through instead. If that exits with code 2, run the command above as written.`;

export const make = Effect.fn("DirectSendSignal.make")(function* (options: {
  readonly client: SignalClient;
  /** The one thread this server lets Limbase wake. Limbase naming any other turns this off. */
  readonly recipientThreadId: ThreadId;
  readonly capacity?: number;
}) {
  const { client, recipientThreadId } = options;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const pending = yield* Queue.dropping<AcceptedSend>(options.capacity ?? 16);
  /** Why sends went no further, and what became of the rest. Never which send, or its text. */
  const counts = {
    replayed: 0,
    "other-command": 0,
    "not-stated-interactive": 0,
    "special-send": 0,
    "no-new-message": 0,
    "too-long": 0,
    "no-own-text": 0,
    "likely-secret": 0,
    dropped: 0,
    "no-scope": 0,
    "not-listed": 0,
    "no-recipient": 0,
    /** Neither try got an answer. The thread's next send asks again. */
    unanswered: 0,
    "bad-answer": 0,
    /** Limbase named nobody to wake. It answers the same when its classifier failed. */
    "no-wake": 0,
    "wake-refused": 0,
    "wake-accepted": 0,
    "wake-repeated": 0,
    /** The recipient could not take it now. The source thread's next send tries again. */
    "wake-failed": 0,
    /** The orchestrator recorded a refusal, which every repeat of the episode then gets too. */
    "wake-refused-for-good": 0,
  } satisfies Record<Skipped, number> & Record<string, number>;

  /**
   * One message per episode, whoever asks: the command id is the episode's, so a repeat replays
   * the first receipt. Success means the recipient's thread accepted it, not that anyone read it.
   */
  const deliver = Effect.fn("DirectSendSignal.deliver")(function* (
    wake: Wake,
    recipient: Recipient,
  ) {
    const key = `fork-direct-send-signal:${wake.episodeId}`;
    const commandId = CommandId.make(`command:${key}`);
    const sent = yield* threads
      .sendToThread({
        ...recipient,
        commandId,
        messageId: MessageId.make(`message:${key}`),
        text: wakeText(wake),
        attachments: [],
        mode: "auto",
        // Not "user": a user's send would release a queue the recipient has on hold.
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.option);
    if (Option.isSome(sent)) {
      counts[sent.value.dispatch.replayed ? "wake-repeated" : "wake-accepted"] += 1;
    } else {
      const final =
        (yield* threads.hasReceipt(commandId)) && !(yield* threads.hasAcceptedReceipt(commandId));
      counts[final ? "wake-refused-for-good" : "wake-failed"] += 1;
    }
    return sent;
  });

  // Limbase's own limit on a judgment is 10 seconds. One more try covers an answer lost on the
  // way; it is the same submission, so it is not judged again.
  const submit = (send: DirectSend) =>
    Effect.suspend(() => {
      const submission = client.submit(send);
      return submission.pipe(
        Effect.timeout("12 seconds"),
        Effect.catch(() => submission.pipe(Effect.timeout("2 seconds"))),
        Effect.option,
      );
    });

  const handle = Effect.fn("DirectSendSignal.handle")(function* (accepted: AcceptedSend) {
    // Read for each send, so an opt-out also covers the sends already waiting here.
    const scope = yield* client.scope.pipe(
      Effect.timeout("2 seconds"),
      Effect.flatMap(decodeScope),
      Effect.exit,
    );
    if (scope._tag === "Failure") return "no-scope" as const;
    const { sourceThreadIds } = scope.value;
    const source = accepted.command.threadId;
    if (!sourceThreadIds.includes(source)) return "not-listed" as const;
    // Limbase's answer alone does not authorize a thread to wake.
    if (scope.value.recipientThreadId !== recipientThreadId) return "no-recipient" as const;
    const recipient = yield* threads
      .getThreadShell(recipientThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      recipient === null ||
      recipient.archivedAt !== null ||
      sourceThreadIds.includes(recipientThreadId)
    ) {
      return "no-recipient" as const;
    }
    const send = readSend(accepted);
    if (typeof send === "string") return send;
    const answer = yield* submit(send);
    if (Option.isNone(answer)) return "unanswered" as const;
    const reply = yield* Effect.exit(decodeReply(answer.value));
    if (reply._tag === "Failure") return "bad-answer" as const;
    const { wake } = reply.value;
    if (wake === null) return "no-wake" as const;
    if (wake.sourceThreadId !== source) return "wake-refused" as const;
    yield* deliver(wake, { projectId: recipient.projectId, threadId: recipient.id });
    return undefined;
  });

  yield* Queue.take(pending).pipe(
    Effect.flatMap(handle),
    // A failure's cause could quote the message, so only the count is kept.
    Effect.catchCause(() => Effect.succeed("bad-answer" as const)),
    Effect.map((outcome) => {
      if (outcome !== undefined) counts[outcome] += 1;
    }),
    Effect.forever,
    Effect.forkScoped,
  );

  const observe: ObserveDirectSend = (command, result, surface) =>
    Effect.sync(() => {
      const accepted = acceptSend(command, result, surface);
      if (typeof accepted === "string") counts[accepted] += 1;
      else if (!Queue.offerUnsafe(pending, accepted)) counts.dropped += 1;
    }).pipe(Effect.ignoreCause);

  return { observe, deliver, counts: counts as Readonly<typeof counts> };
});
