import {
  CommandId,
  IsoDateTime,
  MessageId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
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
import * as Stream from "effect/Stream";

import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { holdsLikelySecret } from "./likelySecret.ts";

/**
 * Submits a message a client's composer sent, on a thread Limbase has opted in, to
 * Limbase, which may answer with one wake for its one observer thread (LH-424). It is off unless
 * `DirectSendSignalSetup.ts` finds the server set up for it.
 *
 * "Composer" is what the client says of its own send. It does not prove a person typed.
 */

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/** One comment in `text`, in UTF-16 units. `end` is exclusive. */
interface CommentRange {
  readonly start: number;
  readonly end: number;
}

export interface DirectSend {
  readonly sourceThreadId: ThreadId;
  readonly messageId: MessageId;
  /** ISO 8601, UTC. */
  readonly sentAt: string;
  readonly channel: "web" | "mobile";
  /** Only what the sender wrote, comments on quotes included. Never the quotes. */
  readonly text: string;
  /** In order, and absent when the sender commented on nothing. */
  readonly comments?: ReadonlyArray<CommentRange>;
}

// These ids reach another agent's prompt and a command line in it, so they hold no spaces, line
// breaks or markup, and cannot start like a flag.
const PlainId = Schema.String.check(Schema.isPattern(/^\w[\w:%.~-]{0,1023}$/));
export const isPlainId = Schema.is(PlainId);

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
  | "not-from-composer"
  | "special-send"
  | "no-new-message"
  | "too-long"
  | "no-own-text"
  | "likely-secret";

// Fields an ordinary composer send carries. Any other field a command sets, one upstream adds
// later included, marks a send that something other than the composer built.
const COMPOSER_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "sentFrom",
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

const channelOf = (command: MessageDispatch): DirectSend["channel"] | undefined => {
  // Our client library says "user" and, unless told otherwise, "web" for every send it makes. Only
  // the marker is a statement of the composer's own.
  if (command.sentFrom !== "composer" || command.createdBy !== "user") return undefined;
  const { creationSource } = command;
  return creationSource === "web" || creationSource === "mobile" ? creationSource : undefined;
};

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|$(?![\s\S]))/gm;
const BLOCKQUOTE = /^[ \t]*>.*$/gm;
const withoutQuotedBlocks = (text: string) => text.replace(FENCED_CODE, "").replace(BLOCKQUOTE, "");

const withoutBlankLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "")
    .join("\n");
const INDENTATION = /^[^\S\n]+/gm;

// Stands for a removed chip until the space around it is gone too. That space is no indentation.
const CHIP = "\uFFFC";
const CHIPS_FIRST_ON_LINE = /^(?:[^\S\n]*\uFFFC)+[^\S\n]*/gm;

/**
 * What the sender wrote: comments stay, and quotes, context chips and pasted blocks go. Each
 * comment gets its own lines and its range in `text`, so Limbase can tell it from a paste. Lines
 * keep their indentation, which is how Limbase knows a paste nothing introduces. Callers cap `raw`,
 * because this runs on the server's one thread.
 */
export const ownText = (raw: string): Pick<DirectSend, "text"> & { comments: CommentRange[] } => {
  const typed = replaceComposerContextReferences(
    withoutQuotedBlocks(
      stripAttachmentOnlyBootstrapPrompt(raw).replace(/^Ultrathink:\s*/i, ""),
      // A stray fence mark would make the chip reader parse the whole text as Markdown.
    ).replace(/`{3,}|~{3,}/g, ""),
    () => CHIP,
  )
    .replace(CHIPS_FIRST_ON_LINE, "")
    .replaceAll(CHIP, "");
  let text = "";
  const comments: CommentRange[] = [];
  const append = (part: string, isComment: boolean) => {
    const own = withoutBlankLines(part);
    if (own === "") return;
    if (text !== "") text += "\n";
    if (isComment) comments.push({ start: text.length, end: text.length + own.length });
    text += own;
  };
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(typed)) {
    append(typed.slice(cursor, start), false);
    append(withoutQuotedBlocks(citation.comment ?? "").trimStart(), true);
    // The space after a citation is no indentation either.
    cursor = end + typed.slice(end).search(/[^ \t]|$/);
  }
  append(typed.slice(cursor), false);
  // A citation this build cannot read still carries its quote in the link.
  return text.includes("t3-citation:") ? { text: "", comments: [] } : { text, comments };
};

// Raw text is longer than what its sender wrote, because a citation link holds its encoded quote.
const MAX_RAW_CHARS = 120_000;
/** Limbase judges nothing past these. */
const MAX_OWN_CHARS = 32_000;
const MAX_COMMENTS = 200;

interface AcceptedSend {
  readonly command: MessageDispatch;
  readonly channel: DirectSend["channel"];
  readonly createdAt: DateTime.Utc;
  /** T3's event sequence once the send was in. Later events on the thread come after it. */
  readonly sequence: number;
}

/** Whether a send may be offered at all, decided without reading its text. */
export const acceptSend = (
  command: OrchestrationV2Command,
  result: OrchestratorV2DispatchResult,
): AcceptedSend | Skipped => {
  if (result.replayed) return "replayed";
  if (command.type !== "message.dispatch") return "other-command";
  const channel = channelOf(command);
  if (channel === undefined) return "not-from-composer";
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
  return { command, channel, createdAt: message.createdAt, sequence: result.sequence };
};

/** Reads the text. Only for a thread Limbase has opted in. */
export const readSend = ({ command, channel, createdAt }: AcceptedSend): DirectSend | Skipped => {
  if (command.text.length > MAX_RAW_CHARS) return "too-long";
  if (isSlashCommand(command)) return "special-send";
  const { text, comments } = ownText(command.text);
  if (text === "") return "no-own-text";
  if (text.length > MAX_OWN_CHARS || comments.length > MAX_COMMENTS) return "too-long";
  // The whole send stays here, because what is left around a secret can still hold part of it.
  if (holdsLikelySecret(text.replace(INDENTATION, ""))) return "likely-secret";
  return {
    sourceThreadId: command.threadId,
    messageId: command.messageId,
    sentAt: DateTime.formatIso(createdAt),
    channel,
    text,
    ...(comments.length === 0 ? {} : { comments }),
  };
};

export type ObserveDirectSend = (
  command: OrchestrationV2Command,
  result: OrchestratorV2DispatchResult,
) => Effect.Effect<void>;

/** Called after each accepted client command. Off unless the server is set up for it. */
export const DirectSendObserver = Context.Reference<ObserveDirectSend>(
  "t3/fork/DirectSendSignal/DirectSendObserver",
  { defaultValue: () => () => Effect.void },
);

export interface Recipient {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}

/** The whole notice: fixed words and the locator, nothing of the message. */
export const wakeText = (
  { episodeId, sourceThreadId, messageId, sentAt }: Wake,
  limbaseCommand: string,
) =>
  `Automated notice from T3 Code. The user did not send this.

Limbase flagged a message in another thread as possible dissatisfaction with how the work is being handled. That is a reason to read it, not a finding.

Episode: ${episodeId}
Thread: ${sourceThreadId}
Message: ${messageId}
Sent: ${sentAt}

Find it by that exact id, never by its place or wording: page back through t3_thread_read for that thread, and if it isn't there, t3_queue with action "list". Read what came before it too.

You see the message as it is now:
- updatedAt the same as Sent: unchanged.
- updatedAt later: in t3_queue, it may have been edited. In t3_thread_read, it was edited or only waited in the queue, and you can't tell which.
- Marked truncated: read the rest first (in t3_queue, action "read" with its queuedRunId).
- In neither: it was withdrawn or is unavailable. Don't guess which message it was.
A changed or missing message leaves this unresolved. It doesn't make it a false alarm.

Once you have assessed this one, run exactly:

${limbaseCommand} signal handled ${episodeId} --thread ${sourceThreadId} --through ${messageId}

It marks this one signal only. If it prints another wake, look that one up the same way. Exit code 2 means nothing was marked.`;

export const make = Effect.fn("DirectSendSignal.make")(function* (options: {
  readonly client: SignalClient;
  /** The one thread this server lets Limbase wake. Limbase naming any other turns this off. */
  readonly recipientThreadId: ThreadId;
  /** How the recipient's shell runs Limbase's CLI. It comes from the server's own setup. */
  readonly limbaseCommand: string;
  readonly capacity?: number;
}) {
  const { client, recipientThreadId } = options;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const pending = yield* Queue.dropping<AcceptedSend>(options.capacity ?? 16);
  /** Why sends went no further, and what became of the rest. Never which send, or its text. */
  const counts = {
    replayed: 0,
    "other-command": 0,
    "not-from-composer": 0,
    "special-send": 0,
    "no-new-message": 0,
    "too-long": 0,
    "no-own-text": 0,
    "likely-secret": 0,
    dropped: 0,
    "no-scope": 0,
    "not-listed": 0,
    "no-source": 0,
    /** Someone else can read the thread through a guest link, or could when it was sent. */
    "source-shared": 0,
    "no-recipient": 0,
    "recipient-shared": 0,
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
  } satisfies Record<Skipped, number> & Record<string, number>;

  /**
   * One message per episode. T3 saves none with a refusal and keeps that refusal under its command
   * id for good, so only one already on record moves on to the next id. After any other failure T3
   * may have the message, and the id stays. Success means accepted, not read.
   */
  const deliver = Effect.fn("DirectSendSignal.deliver")(function* (
    wake: Wake,
    recipient: Recipient,
  ) {
    const key = `fork-direct-send-signal:${wake.episodeId}`;
    const text = wakeText(wake, options.limbaseCommand);
    for (let attempt = 1; ; attempt += 1) {
      const sent = yield* threads
        .sendToThread({
          ...recipient,
          commandId: CommandId.make(`command:${key}${attempt === 1 ? "" : `:${attempt}`}`),
          messageId: MessageId.make(`message:${key}`),
          text,
          attachments: [],
          mode: "auto",
          // Not the user's own send, which from a client would release a queue on hold.
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.asSome,
          Effect.catch((cause) =>
            Effect.succeed(
              cause._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? ("refused-before" as const)
                : Option.none(),
            ),
          ),
        );
      if (sent === "refused-before") continue;
      if (Option.isNone(sent)) counts["wake-failed"] += 1;
      else counts[sent.value.dispatch.replayed ? "wake-repeated" : "wake-accepted"] += 1;
      return sent;
    }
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

  const readThread = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, []).pipe(
      Effect.map(({ thread }) => thread),
      // An archive drops the guest link, so an archived thread no longer says whether it had one.
      Effect.filterOrFail((thread) => thread.archivedAt === null && thread.deletedAt === null),
      Effect.option,
    );
  /** As `GuestShareDecider.ts` has it: a link that ran out stays on the thread and opens nothing. */
  const isSharedAt = ({ guestShare }: OrchestrationV2AppThread, at: DateTime.Utc) =>
    guestShare != null && !(DateTime.toEpochMillis(at) >= Date.parse(guestShare.expiresAt));
  /** Whether a guest link was opened or closed since the send. True when that cannot be read. */
  const linkChangedSince = ({ command: { threadId }, sequence }: AcceptedSend) =>
    threads.getThreadEventSequence(threadId).pipe(
      Effect.flatMap((throughSequence) =>
        threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: sequence,
            throughSequence,
            eventType: "thread.guest-share-updated",
          })
          .pipe(Stream.runHead),
      ),
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => true),
    );
  /** The recipient, or why neither the send nor a locator may go anywhere now. */
  const openRoute = Effect.fnUntraced(function* (accepted: AcceptedSend) {
    const source = yield* readThread(accepted.command.threadId);
    if (Option.isNone(source)) return "no-source" as const;
    if (isSharedAt(source.value, accepted.createdAt) || (yield* linkChangedSince(accepted))) {
      return "source-shared" as const;
    }
    const recipient = yield* readThread(recipientThreadId);
    if (Option.isNone(recipient)) return "no-recipient" as const;
    if (isSharedAt(recipient.value, yield* DateTime.now)) return "recipient-shared" as const;
    return { projectId: recipient.value.projectId, threadId: recipientThreadId };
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
    if (
      scope.value.recipientThreadId !== recipientThreadId ||
      sourceThreadIds.includes(recipientThreadId)
    ) {
      return "no-recipient" as const;
    }
    const route = yield* openRoute(accepted);
    if (typeof route === "string") return route;
    const send = readSend(accepted);
    if (typeof send === "string") return send;
    const answer = yield* submit(send);
    if (Option.isNone(answer)) return "unanswered" as const;
    const reply = yield* Effect.exit(decodeReply(answer.value));
    if (reply._tag === "Failure") return "bad-answer" as const;
    const { wake } = reply.value;
    if (wake === null) return "no-wake" as const;
    if (wake.sourceThreadId !== source) return "wake-refused" as const;
    // A judgment takes seconds, and either thread can be shared meanwhile. The wake stays open at
    // Limbase, so a later send brings it back.
    const recipient = yield* openRoute(accepted);
    if (typeof recipient === "string") return recipient;
    yield* deliver(wake, recipient);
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
    forkParked,
  );

  const observe: ObserveDirectSend = (command, result) =>
    Effect.sync(() => {
      const accepted = acceptSend(command, result);
      if (typeof accepted === "string") counts[accepted] += 1;
      else if (!Queue.offerUnsafe(pending, accepted)) counts.dropped += 1;
    }).pipe(Effect.ignoreCause);

  return { observe, deliver, counts: counts as Readonly<typeof counts> };
});
