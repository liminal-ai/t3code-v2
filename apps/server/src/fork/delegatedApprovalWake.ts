/**
 * The ids of the wakes `DelegatedRequestTimeout.ts` sends, in a file of their own so that
 * `NotificationMailbox.ts` can name them without importing the module, which imports it back.
 */
import { MessageId, type RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

const MESSAGE_PREFIX = "message:fork-delegated-approval:";
const ITEM_PREFIX = IdAllocator.derive.userTurnItem({ messageId: MessageId.make(MESSAGE_PREFIX) });

export const wakeKey = (parentThreadId: ThreadId, requestId: RuntimeRequestId) =>
  `${parentThreadId}:${requestId}`;

export const approvalWakeMessageId = (parentThreadId: ThreadId, requestId: RuntimeRequestId) =>
  MessageId.make(`${MESSAGE_PREFIX}${wakeKey(parentThreadId, requestId)}`);

/** The wake shares a delegated result's source kind, but reports a request that ends on its own. */
export const isApprovalWakeItem = (item: Pick<OrchestrationV2TurnItem, "id">) =>
  item.id.startsWith(ITEM_PREFIX);
