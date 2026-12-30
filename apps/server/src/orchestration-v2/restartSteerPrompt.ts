import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";

import { hasClaudeSkillMention } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

type PromptPart = Parameters<typeof withMessageSenderNote>[0] &
  Pick<OrchestrationV2ConversationMessage, "text" | "context" | "createdBy">;

const promptPartText = (
  part: PromptPart,
  previousCreatedBy: PromptPart["createdBy"] | undefined,
) => {
  const text = withMessageSenderNote(
    part,
    projectComposerContextForProvider({
      text: part.text,
      records: part.context?.records ?? [],
    }),
  );
  return part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
};

const canJoinPrompt = (message: OrchestrationV2ConversationMessage) =>
  message.delegatedCompletion === undefined &&
  message.notification === undefined &&
  !isSlashCommand(message) &&
  !isProviderCommand(message);

/** Adds the queued steers waiting for `run` to its first prompt, in order, while they fit. */
export const joinWaitingSteers = Effect.fn("ProviderTurnStartService.joinWaitingSteers")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly promptText: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { run, session } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const steers: Array<{
      readonly queued: OrchestrationV2Run;
      readonly message: OrchestrationV2ConversationMessage;
    }> = [];
    let { promptText, attachments } = input;
    if (!canJoinPrompt(input.providerMessage)) return { steers, promptText, attachments };
    const { thread, runs } = yield* store.getThreadRecords(run.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const waiting = runs
      .filter((queued) => queued.steerWhenReadyRunId === run.id)
      .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
    if (waiting.length === 0) return { steers, promptText, attachments };
    const messages = yield* store.getMessagesById(
      run.threadId,
      waiting.map((queued) => queued.userMessageId),
    );
    let previous = input.providerMessage;
    for (const queued of waiting) {
      const message = messages.get(queued.userMessageId);
      if (
        message === undefined ||
        !canJoinPrompt(message) ||
        queued.freshContext === true ||
        queued.outputSchema !== undefined ||
        !modelSelectionsEqual(
          (message.followsThreadSelection === true ? thread : queued).modelSelection,
          run.modelSelection,
        ) ||
        // Claude expands one skill per message, so a steer naming one keeps its own turn.
        (session.driver === "claudeAgent" && hasClaudeSkillMention(message.text))
      )
        break;
      const text = promptPartText(
        withMessageReferences(message, session, false),
        previous.createdBy,
      );
      const joined = [promptText, text].filter((part) => part !== "").join("\n\n");
      const files = [...attachments, ...message.attachments];
      if (
        joined.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
        getProviderAttachmentLimitError(files) !== undefined
      )
        break;
      promptText = joined;
      attachments = files;
      previous = message;
      steers.push({ queued, message });
    }
    return { steers, promptText, attachments };
  },
);

export type OfferedMessage = NonNullable<
  OrchestrationV2RunAttempt["promptOffer"]
>["messages"][number];

/**
 * The version of a message a prompt carries, from the message itself: a receipt moves its turn
 * item's time. An edit, or steering an edited one into the run, makes it another version.
 */
export const offeredMessage = (
  message: Pick<OrchestrationV2ConversationMessage, "id" | "updatedAt">,
): OfferedMessage => ({
  messageId: message.id,
  updatedAt: DateTime.formatIso(message.updatedAt),
});

export const isOfferedMessage = (
  offered: ReadonlyArray<OfferedMessage>,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "updatedAt"> | undefined,
) => {
  if (message === undefined) return false;
  const { messageId, updatedAt } = offeredMessage(message);
  return offered.some((entry) => entry.messageId === messageId && entry.updatedAt === updatedAt);
};

/** What a thread, and a parent waiting on it, hear when nobody knows whether `what` arrived. */
export const deliveryUncertain = (what: string) =>
  `${what} may or may not have reached the agent, so T3 Code will not send it again. Check what was done before you retry.`;

/**
 * Every message the given attempts' prompts may have delivered. A prompt whose provider turn says
 * it was dropped delivered nothing.
 */
export const uncertainMessages = (
  attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "promptOffer">>,
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "promptDropped">>,
): ReadonlyArray<OfferedMessage> =>
  attempts.flatMap((attempt) =>
    turns.some((turn) => turn.runAttemptId === attempt.id && turn.promptDropped === true)
      ? []
      : (attempt.promptOffer?.messages ?? []),
  );

/** Run signal of the notice on a steer that a replacement, not Stop, left unconfirmed. */
export const carriedSteerSignal = (messageId: MessageId) => `carried-steer:${messageId}`;

type UserMessageItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

/** Ends an unread steer that an earlier prompt of its run may have delivered, and says so. */
export const unconfirmedSteerItems = (
  item: UserMessageItem,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2TurnItem> => [
  { ...item, status: "cancelled", completedAt: now, updatedAt: now },
  {
    id: IdAllocator.derive.runSignalTurnItem({
      runId: item.runId!,
      signal: carriedSteerSignal(item.messageId),
    }),
    threadId: item.threadId,
    runId: item.runId,
    nodeId: item.nodeId,
    providerThreadId: item.providerThreadId,
    providerTurnId: item.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: item.ordinal,
    type: "system_notice",
    status: "completed",
    title: "Steer delivery not confirmed",
    message: `${deliveryUncertain("A steer sent with the interrupted prompt")} It said: "${item.text}"`,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  },
];

/** Moves a queued steer that `run`'s first prompt carried out of the queue and into the run. */
export const joinedSteerEvents = (input: {
  readonly run: OrchestrationV2Run;
  readonly queued: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly node: OrchestrationV2ExecutionNode;
  readonly message: OrchestrationV2ConversationMessage;
  /** Cancelled when nobody knows whether the prompt arrived. */
  readonly delivery: "completed" | "cancelled";
  readonly now: DateTime.Utc;
}) => {
  const { run, queued, attempt, node, message, delivery, now } = input;
  const settled = { status: "cancelled" as const, completedAt: now };
  const delivered: OrchestrationV2ConversationMessage = {
    ...Struct.omit(message, ["followsThreadSelection"]),
    runId: run.id,
    nodeId: run.rootNodeId,
    updatedAt: now,
  };
  const item: OrchestrationV2TurnItem = {
    ...Struct.omit(delivered, ["role", "streaming", "createdAt"]),
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    // The write places it after the run's other items.
    ordinal: 0,
    status: delivery,
    title: null,
    startedAt: now,
    completedAt: now,
    type: "user_message",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
  };
  const cancelled: OrchestrationV2Run = {
    ...Struct.omit(queued, ["steerWhenReadyRunId"]),
    ...settled,
    queuePosition: null,
  };
  return [
    { type: "run.updated", runId: queued.id, payload: cancelled },
    { type: "run-attempt.updated", runId: queued.id, payload: { ...attempt, ...settled } },
    { type: "node.updated", runId: queued.id, payload: { ...node, ...settled } },
    { type: "message.updated", runId: run.id, payload: delivered },
    { type: "turn-item.updated", runId: run.id, payload: item },
  ] as const;
};

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const pendingSteers =
      attempt.reason === "steering_restart"
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.messageId !== providerMessage.id &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [item]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const messages =
      pendingSteers.length === 0
        ? new Map<MessageId, OrchestrationV2ConversationMessage>()
        : yield* store.getMessagesById(
            providerMessage.threadId,
            pendingSteers.map((steer) => steer.messageId),
          );
    const offering =
      pendingSteers.length === 0
        ? []
        : input.attempts.filter(
            (previous) => previous.runId === attempt.runId && previous.promptOffer != null,
          );
    const offered =
      offering.length === 0
        ? []
        : uncertainMessages(
            offering,
            (yield* store.getThreadRecords(providerMessage.threadId, ["providerTurns"], {
              providerTurnAttemptIds: offering.map(({ id }) => id),
            })).providerTurns,
          );
    // What an earlier prompt may have delivered ends here, whatever the next prompt can carry.
    const unconfirmedSteers = pendingSteers.filter((steer) =>
      isOfferedMessage(offered, messages.get(steer.messageId)),
    );
    const canCarrySteers =
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      );
    const carriedSteers = pendingSteers.flatMap((steer) => {
      const message = messages.get(steer.messageId);
      return canCarrySteers &&
        message !== undefined &&
        !unconfirmedSteers.includes(steer) &&
        steer.providerThreadId === attempt.providerThreadId &&
        !steer.textOmitted &&
        !isSlashCommandMessage({ role: "user", text: steer.text })
        ? [
            {
              ...withMessageReferences(steer, input.session, false),
              version: offeredMessage(message),
            },
          ]
        : [];
    });
    const promptMessages = [...carriedSteers, providerMessage];
    const promptText = promptMessages
      .map((part, index) => promptPartText(part, promptMessages[index - 1]?.createdBy))
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      promptText,
      promptAttachments,
      unconfirmedSteers,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
      promptMessageVersions: [
        ...carriedSteers.map((steer) => steer.version),
        offeredMessage(providerMessage),
      ],
    };
  },
);
