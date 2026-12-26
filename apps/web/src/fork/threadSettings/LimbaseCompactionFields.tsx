import {
  COMPACTION_FIELDS,
  type CompactionNotice,
  compactionFieldText,
  compactionMessages,
  hasCompactionRefusal,
  observeCompactionValue,
  planCompactionCommit,
  trackCompactionDrafts,
  withCompactionDraft,
  withCompactionRefusal,
} from "@t3tools/client-runtime/fork/limbase-compaction";
import type {
  CompactionField,
  LimbaseCompaction,
  LimbaseCompactionPatch,
} from "@t3tools/contracts/fork/forkSettings";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { DraftInput } from "../../components/ui/draft-input";
import type { WriteStatus } from "./useAcknowledgedWrites";

const STATUS_TEXT = {
  saving: "Saving…",
  retrying: "Saved. The card could not reload its settings and is trying again.",
} as const satisfies Record<NonNullable<WriteStatus>, string>;

/**
 * Each field's committed draft and its refusal, for one owner. The owner calls this where it
 * stays mounted, so closing the popover that holds the fields keeps a refused draft and its alert.
 */
export function useCompactionDrafts(input: {
  readonly value: LimbaseCompaction;
  readonly blockingMessages: (next: LimbaseCompaction) => ReadonlyArray<string>;
  readonly write: (patch: LimbaseCompactionPatch) => Promise<string | null>;
}) {
  const [tracked, setTracked] = useState(() => trackCompactionDrafts(input.value));
  const state = observeCompactionValue(tracked, input.value);
  if (state !== tracked) setTracked((current) => observeCompactionValue(current, input.value));

  const commit = async (field: CompactionField, text: string) => {
    const plan = planCompactionCommit({
      value: input.value,
      field,
      text,
      blockingMessages: input.blockingMessages,
    });
    if (plan.kind === "unchanged") {
      setTracked((current) =>
        withCompactionRefusal(withCompactionDraft(current, field, null), field, null),
      );
      return;
    }
    setTracked((current) => withCompactionDraft(current, field, text));
    if (plan.kind === "refused") {
      setTracked((current) => withCompactionRefusal(current, field, plan.message));
      return;
    }
    const refused = await input.write(plan.patch);
    setTracked((current) =>
      withCompactionRefusal(
        refused === null ? withCompactionDraft(current, field, null) : current,
        field,
        refused,
      ),
    );
  };

  return { state, commit, refused: hasCompactionRefusal(state) };
}

export type CompactionDrafts = ReturnType<typeof useCompactionDrafts>;

export function LimbaseCompactionFields(props: {
  readonly idPrefix: string;
  readonly value: LimbaseCompaction;
  readonly drafts: CompactionDrafts;
  readonly placeholders: Record<CompactionField, string>;
  readonly notices: ReadonlyArray<CompactionNotice>;
  readonly disabled: boolean;
  readonly status: WriteStatus;
  readonly messagesClassName?: string;
  readonly inputSize?: "sm" | "compact";
  readonly renderRow: (row: {
    readonly field: CompactionField;
    readonly label: string;
    readonly inputId: string;
    readonly input: React.ReactNode;
  }) => React.ReactNode;
}) {
  const { state, commit } = props.drafts;
  const messages = compactionMessages(state, props.notices);

  return (
    <>
      {COMPACTION_FIELDS.map(({ field, label }) => {
        const inputId = `${props.idPrefix}-${field}`;
        return props.renderRow({
          field,
          label,
          inputId,
          input: (
            <DraftInput
              id={inputId}
              size={props.inputSize ?? "sm"}
              className="w-full min-w-0"
              value={compactionFieldText(state, props.value, field)}
              placeholder={props.placeholders[field]}
              disabled={props.disabled}
              readOnly={props.status !== null}
              aria-invalid={state.refusals[field] !== undefined || undefined}
              onCommit={(next) => void commit(field, next)}
              spellCheck={false}
            />
          ),
        });
      })}
      {messages.length > 0 || props.status !== null ? (
        <div className={cn("flex flex-col gap-1", props.messagesClassName)}>
          {props.status !== null ? (
            <p role="status" className="text-2xs leading-snug text-muted-foreground">
              {STATUS_TEXT[props.status]}
            </p>
          ) : null}
          {messages.map((message) => (
            <p
              key={message.text}
              role={message.tone === "error" ? "alert" : undefined}
              className={cn(
                "text-2xs leading-snug",
                message.tone === "error" ? "text-destructive" : "text-warning",
              )}
            >
              {message.text}
            </p>
          ))}
        </div>
      ) : null}
    </>
  );
}
