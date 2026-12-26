/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  INSTANCE_SETTINGS_WRITE_SCOPE,
  limbaseHomeOf,
} from "@t3tools/client-runtime/fork/fork-settings";
import {
  instanceBlockingMessages,
  instancePlaceholders,
  resolveInstanceCompaction,
  warningNotices,
} from "@t3tools/client-runtime/fork/limbase-compaction";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  LimbaseCompactionInstanceView,
  LimbaseCompactionPatch,
} from "@t3tools/contracts/fork/forkSettings";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { forkSettings } from "../../state/forkSettings";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { LimbaseCompactionFields, useCompactionDrafts } from "./LimbaseCompactionFields";
import { useAcknowledgedWrites, type WriteStatus } from "./useAcknowledgedWrites";

const DESCRIPTIONS = {
  compactAt:
    "Limbase compacts a thread once it passes this many tokens (700k) or this share of the model's window (70%). A thread's own setting wins, and a change reaches each thread at its next turn. Empty uses Limbase's default for the model.",
  downTo:
    "How large a view a compaction leaves, at least 24k and below compact at. Empty uses Limbase's default for the model.",
} as const;

export function LimbaseInstanceCompaction(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly config: unknown;
}) {
  if (limbaseHomeOf(props.config) === "") return null;
  return (
    <LimbaseInstanceCompactionRows
      key={`${props.environmentId}\n${props.instanceId}`}
      environmentId={props.environmentId}
      instanceId={props.instanceId}
    />
  );
}

function LimbaseInstanceCompactionRows(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const canManage = useEnvironmentScope(props.environmentId, INSTANCE_SETTINGS_WRITE_SCOPE);
  const save = useAtomCommand(forkSettings.setInstance, { reportFailure: false });
  const { data, status, write } = useAcknowledgedWrites(
    `${props.environmentId}:${props.instanceId}`,
    forkSettings.instance({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
    (settings) =>
      save({
        environmentId: props.environmentId,
        input: { instanceId: props.instanceId, settings },
      }),
  );
  const compaction = data?.limbaseCompaction;
  if (compaction === undefined) return null;
  return (
    <LimbaseInstanceCompactionFields
      instanceId={props.instanceId}
      compaction={compaction}
      disabled={!canManage}
      status={status}
      write={(limbaseCompaction) => write({ limbaseCompaction })}
    />
  );
}

function LimbaseInstanceCompactionFields(props: {
  readonly instanceId: ProviderInstanceId;
  readonly compaction: LimbaseCompactionInstanceView;
  readonly disabled: boolean;
  readonly status: WriteStatus;
  readonly write: (patch: LimbaseCompactionPatch) => Promise<string | null>;
}) {
  const { compaction } = props;
  const drafts = useCompactionDrafts({
    value: compaction.value,
    blockingMessages: (next) => instanceBlockingMessages(compaction.defaults, next),
    write: props.write,
  });
  return (
    <div data-testid="instance-limbase-compaction">
      <LimbaseCompactionFields
        idPrefix={`provider-instance-${props.instanceId}-limbase-compaction`}
        value={compaction.value}
        drafts={drafts}
        placeholders={instancePlaceholders(compaction.defaults)}
        notices={warningNotices(resolveInstanceCompaction(compaction.defaults, compaction.value))}
        disabled={props.disabled}
        status={props.status}
        messagesClassName="px-4 pb-3 sm:px-5"
        renderRow={({ field, label, inputId, input }) => (
          <SettingsRow
            key={field}
            title={<label htmlFor={inputId}>Limbase: {label.toLowerCase()}</label>}
            description={DESCRIPTIONS[field]}
            control={
              <div className="flex w-full min-w-0 @min-[32rem]/settings-row:w-56">{input}</div>
            }
          />
        )}
      />
    </div>
  );
}
