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
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * Offers a message sent from an interactive client to an outside scorer, which may answer with
 * one wake for one fixed thread (LH-424). Nothing installs it yet, so it is off everywhere.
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

// These ids reach another agent's prompt, so they cannot hold spaces, line breaks or markup.
const PlainId = Schema.String.check(Schema.isPattern(/^[\w:%.~-]{1,1024}$/));
const isPlainId = Schema.is(PlainId);

/** The message that first crossed the threshold, frozen by the scorer under one episode id. */
export const Wake = Schema.Struct({
  episodeId: Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/)),
  sourceThreadId: PlainId.pipe(Schema.decodeTo(ThreadId)),
  messageId: PlainId.pipe(Schema.decodeTo(MessageId)),
  sentAt: IsoDateTime.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/)),
});
export type Wake = typeof Wake.Type;
const decodeAnswer = Schema.decodeUnknownEffect(Schema.Struct({ wake: Schema.NullOr(Wake) }));

/** The scorer could not be asked. Carries no detail, because a detail could quote the message. */
export class ScorerUnavailable extends Schema.TaggedError<ScorerUnavailable>()(
  "ScorerUnavailable",
  {},
) {}

type Skipped =
  | "replayed"
  | "other-command"
  | "not-stated-interactive"
  | "special-send"
  | "no-new-message"
  | "no-own-text";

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

/** What the sender wrote: comments stay, and quotes, context chips and pasted blocks go. */
export const ownText = (raw: string): string => {
  let text = withoutQuotedBlocks(
    stripAttachmentOnlyBootstrapPrompt(raw).replace(/^Ultrathink:\s*/i, ""),
  );
  text = replaceComposerContextReferences(text, () => "");
  for (const { source, citation } of collectAssistantCitations(text)) {
    text = text.replace(source, () => `\n${withoutQuotedBlocks(citation.comment ?? "")}\n`);
  }
  // A citation this build cannot read still carries its quote in the link.
  if (text.includes("t3-citation:")) return "";
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
};

/** Reads the text only after everything else about the send qualifies. */
export const readDirectSend = (
  command: OrchestrationV2Command,
  result: OrchestratorV2DispatchResult,
  surface: unknown,
): DirectSend | Skipped => {
  if (result.replayed) return "replayed";
  if (command.type !== "message.dispatch") return "other-command";
  const channel = channelOf(command, surface);
  if (channel === undefined) return "not-stated-interactive";
  if (
    Object.entries(command).some(
      ([field, value]) => value !== undefined && !COMPOSER_FIELDS.has(field),
    ) ||
    command.dispatchMode.type === "defer_start" ||
    command.context?.guest !== undefined ||
    isSlashCommand(command)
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
  const text = ownText(command.text);
  if (text === "") return "no-own-text";
  return {
    sourceThreadId: command.threadId,
    messageId: command.messageId,
    sentAt: DateTime.formatIso(message.createdAt),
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

export interface DirectSendSignalOptions {
  readonly sourceThreadIds: ReadonlySet<ThreadId>;
  readonly recipient: { readonly projectId: ProjectId; readonly threadId: ThreadId };
  /**
   * Answers `{ wake }`, null for none. Any other shape counts as unscored, not as a no. Must
   * accept the same `messageId` twice.
   */
  readonly score: (send: DirectSend) => Effect.Effect<unknown, ScorerUnavailable>;
  readonly capacity?: number;
  readonly timeout?: Duration.Input;
}

const wakeText = (wake: Wake) =>
  [
    "Direct-send signal. Read the original before you decide anything.",
    `Episode: ${wake.episodeId}`,
    `Thread: ${wake.sourceThreadId}`,
    `Message: ${wake.messageId}`,
    `Sent: ${wake.sentAt}`,
  ].join("\n");

export const make = Effect.fn("DirectSendSignal.make")(function* (
  options: DirectSendSignalOptions,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const pending = yield* Queue.dropping<DirectSend>(options.capacity ?? 16);
  const counts: Record<
    | Skipped
    | "offered"
    | "dropped"
    | "scored"
    | "score-failed"
    | "wake-accepted"
    | "wake-repeated"
    | "wake-failed",
    number
  > = {
    replayed: 0,
    "other-command": 0,
    "not-stated-interactive": 0,
    "special-send": 0,
    "no-new-message": 0,
    "no-own-text": 0,
    offered: 0,
    dropped: 0,
    scored: 0,
    "score-failed": 0,
    "wake-accepted": 0,
    "wake-repeated": 0,
    "wake-failed": 0,
  };
  const isSource = (threadId: ThreadId) =>
    options.sourceThreadIds.has(threadId) && threadId !== options.recipient.threadId;

  /**
   * One message per episode, whoever asks: the command id is the episode's, so a repeat replays
   * the first receipt. Success means the recipient's thread accepted it, not that anyone read it.
   */
  const deliver = Effect.fn("DirectSendSignal.deliver")(function* (wake: Wake) {
    if (!isSource(wake.sourceThreadId)) {
      counts["wake-failed"] += 1;
      return Option.none<ThreadManagementService.ThreadManagementSendResult>();
    }
    const key = `fork-direct-send-signal:${wake.episodeId}`;
    const sent = yield* threads
      .sendToThread({
        ...options.recipient,
        commandId: CommandId.make(`command:${key}`),
        messageId: MessageId.make(`message:${key}`),
        text: wakeText(wake),
        attachments: [],
        mode: "auto",
        // Not "user": a user's send would release a queue the recipient has on hold.
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.option);
    if (Option.isNone(sent)) counts["wake-failed"] += 1;
    else counts[sent.value.dispatch.replayed ? "wake-repeated" : "wake-accepted"] += 1;
    return sent;
  });

  const judge = (send: DirectSend) =>
    Effect.suspend(() => options.score(send)).pipe(
      Effect.flatMap(decodeAnswer),
      Effect.timeout(options.timeout ?? "10 seconds"),
      Effect.matchCauseEffect({
        // The cause can quote the message, so only the count and the id are kept.
        onFailure: () => {
          counts["score-failed"] += 1;
          return Effect.logWarning("fork.direct-send-signal.unscored", {
            messageId: send.messageId,
          });
        },
        onSuccess: ({ wake }) => {
          counts.scored += 1;
          return wake === null ? Effect.void : Effect.asVoid(deliver(wake));
        },
      }),
      Effect.catchDefect(() => Effect.sync(() => void (counts["wake-failed"] += 1))),
    );
  yield* Queue.take(pending).pipe(Effect.flatMap(judge), Effect.forever, Effect.forkScoped);

  const observe: ObserveDirectSend = (command, result, surface) =>
    Effect.sync(() => {
      if (!("threadId" in command) || !isSource(command.threadId)) return;
      const send = readDirectSend(command, result, surface);
      if (typeof send === "string") {
        counts[send] += 1;
        return;
      }
      counts[Queue.offerUnsafe(pending, send) ? "offered" : "dropped"] += 1;
    }).pipe(Effect.ignoreCause);

  return { observe, deliver, counts: counts as Readonly<typeof counts> };
});
