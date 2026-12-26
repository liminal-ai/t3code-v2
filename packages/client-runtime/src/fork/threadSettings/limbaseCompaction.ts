/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  blockingProblems,
  type CompactionField,
  formatTokenAmount,
  formatTokens,
  type LimbaseCompaction,
  type LimbaseCompactionDefaults,
  type LimbaseCompactionPatch,
  type LimbaseCompactionThreadView,
  type LimbaseProfileName,
  parseTokenAmount,
  patchLimbaseCompaction,
  resolveLimbaseCompaction,
  type ResolvedAmount,
  type ResolvedCompaction,
} from "@t3tools/contracts/fork/forkSettings";

export interface CompactionNotice {
  readonly tone: "error" | "warning";
  readonly text: string;
}

export const COMPACTION_FIELDS = [
  { field: "compactAt", label: "Compact at" },
  { field: "downTo", label: "Down to" },
] as const satisfies ReadonlyArray<{ field: CompactionField; label: string }>;

const PROFILE_LABELS: Record<LimbaseProfileName, string> = {
  haiku: "Haiku models",
  standard: "200k models",
  "1m": "1M models",
};

const resolveThreadCompaction = (view: LimbaseCompactionThreadView, value: LimbaseCompaction) =>
  resolveLimbaseCompaction({
    thread: value,
    instance: view.instance,
    defaults: view.profile === null ? undefined : view.defaults.profiles[view.profile],
    contextWindow: view.contextWindow,
    hardLimit: view.hardLimit,
    coldReturnSize: view.defaults.coldReturnSize,
  });

/** The policy Limbase holds, or before the thread has a Limbase thread, the one T3 would create it with. */
export const threadPolicyShown = (view: LimbaseCompactionThreadView) =>
  view.applied ?? resolveThreadCompaction(view, view.value).policy ?? null;

export const resolveInstanceCompaction = (
  defaults: LimbaseCompactionDefaults,
  value: LimbaseCompaction,
) =>
  resolveLimbaseCompaction({
    thread: {},
    instance: value,
    defaults: undefined,
    contextWindow: null,
    hardLimit: null,
    coldReturnSize: defaults.coldReturnSize,
  });

const inheritedLabel = (
  inherited: ResolvedAmount | undefined,
  profile: LimbaseProfileName | null,
) => {
  if (inherited === undefined) return "Limbase default, once the model reports its window";
  if (inherited.source === "default") {
    return `Default for ${profile === null ? "this model" : PROFILE_LABELS[profile]}: ${formatTokenAmount(inherited.amount)}`;
  }
  const tokens =
    "percent" in inherited.amount && inherited.tokens !== null
      ? ` (${formatTokens(inherited.tokens)})`
      : "";
  return `Instance: ${formatTokenAmount(inherited.amount)}${tokens}`;
};

export const threadPlaceholders = (view: LimbaseCompactionThreadView) => {
  const inherited = resolveThreadCompaction(view, {});
  return {
    compactAt: inheritedLabel(inherited.compactAt, view.profile),
    downTo: inheritedLabel(inherited.downTo, view.profile),
  } satisfies Record<CompactionField, string>;
};

export const instancePlaceholders = (defaults: LimbaseCompactionDefaults) => {
  const { profiles } = defaults;
  return {
    compactAt: `Default: ${formatTokens(profiles["1m"].trigger)} on 1M, ${formatTokens(profiles.standard.trigger)} on 200k`,
    downTo: `Default: ${formatTokens(profiles["1m"].target)} on 1M, ${formatTokens(profiles.standard.target)} on 200k`,
  } satisfies Record<CompactionField, string>;
};

/** What a blank field falls back to: the instance's value, Limbase's default for the model, or both. */
export const threadBlankHint = (view: LimbaseCompactionThreadView) => {
  const inherited = resolveThreadCompaction(view, {});
  const sources = new Set(
    COMPACTION_FIELDS.map(({ field }) => inherited[field]?.source ?? "default"),
  );
  if (!sources.has("default")) return "Blank uses the instance setting.";
  if (!sources.has("instance")) return "Blank uses Limbase's default for the model.";
  return "Blank uses the instance setting, or Limbase's default for the model.";
};

export const threadBlockingMessages = (
  view: LimbaseCompactionThreadView,
  value: LimbaseCompaction,
) => blockingProblems(resolveThreadCompaction(view, value), "thread").map(({ message }) => message);

export const instanceBlockingMessages = (
  defaults: LimbaseCompactionDefaults,
  value: LimbaseCompaction,
) =>
  blockingProblems(resolveInstanceCompaction(defaults, value), "instance").map(
    ({ message }) => message,
  );

export const warningNotices = (resolved: ResolvedCompaction): ReadonlyArray<CompactionNotice> =>
  resolved.problems
    .filter((problem) => problem.severity === "warning")
    .map(({ message }) => ({ tone: "warning", text: message }));

export const threadNotices = (
  view: LimbaseCompactionThreadView,
): ReadonlyArray<CompactionNotice> => {
  const savedValueRefusals = threadBlockingMessages(view, view.value);
  const kept =
    view.applied === null
      ? "Limbase uses its own default"
      : `Limbase keeps ${formatTokens(view.applied.trigger)} → ${formatTokens(view.applied.target)}`;
  return [
    ...(savedValueRefusals.length === 0
      ? []
      : [
          {
            tone: "error" as const,
            text: `${savedValueRefusals.join(" ")} ${kept} until you change it.`,
          },
        ]),
    ...warningNotices(resolveThreadCompaction(view, view.value)),
  ];
};

const UNREADABLE = "Write tokens, like 700k, or a share of the window, like 70%.";

type ByField = Partial<Record<CompactionField, string>>;

/** Each field's uncommitted text and its refusal, for one owner, and the value they were typed on. */
export interface CompactionDrafts {
  readonly seen: LimbaseCompaction;
  readonly drafts: ByField;
  readonly refusals: ByField;
}

const withEntry = (current: ByField, field: CompactionField, text: string | null): ByField => {
  const next = { ...current };
  if (text === null) delete next[field];
  else next[field] = text;
  return next;
};

export const trackCompactionDrafts = (value: LimbaseCompaction): CompactionDrafts => ({
  seen: value,
  drafts: {},
  refusals: {},
});

/**
 * A field's draft and refusal go when its own saved value changes; saving one field keeps the
 * other's. Returns `state` itself while the saved value is the same.
 */
export function observeCompactionValue(
  state: CompactionDrafts,
  value: LimbaseCompaction,
): CompactionDrafts {
  if (JSON.stringify(state.seen) === JSON.stringify(value)) return state;
  const changed = COMPACTION_FIELDS.map(({ field }) => field).filter(
    (field) => JSON.stringify(state.seen[field]) !== JSON.stringify(value[field]),
  );
  const drop = (current: ByField) =>
    changed.reduce((next, field) => withEntry(next, field, null), current);
  return { seen: value, drafts: drop(state.drafts), refusals: drop(state.refusals) };
}

export const withCompactionDraft = (
  state: CompactionDrafts,
  field: CompactionField,
  text: string | null,
): CompactionDrafts => ({ ...state, drafts: withEntry(state.drafts, field, text) });

export const withCompactionRefusal = (
  state: CompactionDrafts,
  field: CompactionField,
  message: string | null,
): CompactionDrafts => ({ ...state, refusals: withEntry(state.refusals, field, message) });

export const hasCompactionRefusal = (state: CompactionDrafts) =>
  Object.keys(state.refusals).length > 0;

/** What the field shows: its draft, else its own saved value, else blank. */
export const compactionFieldText = (
  state: CompactionDrafts,
  value: LimbaseCompaction,
  field: CompactionField,
) => {
  const own = value[field];
  return state.drafts[field] ?? (own === undefined ? "" : formatTokenAmount(own));
};

export type CompactionCommit =
  /** The text is the saved value: drop the field's draft and refusal. */
  | { readonly kind: "unchanged" }
  /** Keep the draft and show why it cannot be saved. */
  | { readonly kind: "refused"; readonly message: string }
  /** Keep the draft while the patch saves. */
  | { readonly kind: "save"; readonly patch: LimbaseCompactionPatch };

export function planCompactionCommit(input: {
  readonly value: LimbaseCompaction;
  readonly field: CompactionField;
  readonly text: string;
  readonly blockingMessages: (next: LimbaseCompaction) => ReadonlyArray<string>;
}): CompactionCommit {
  const { value, field, text } = input;
  const own = value[field];
  if (text.trim() === (own === undefined ? "" : formatTokenAmount(own)))
    return { kind: "unchanged" };
  const amount = text.trim() === "" ? undefined : parseTokenAmount(text);
  if (text.trim() !== "" && amount === undefined) return { kind: "refused", message: UNREADABLE };
  const patch = { [field]: amount ?? null };
  const blocking = input.blockingMessages(patchLimbaseCompaction(value, patch));
  if (blocking.length > 0) return { kind: "refused", message: blocking.join(" ") };
  return { kind: "save", patch };
}

/** Each field's refusal, then the notices, once per text. */
export const compactionMessages = (
  state: CompactionDrafts,
  notices: ReadonlyArray<CompactionNotice>,
): ReadonlyArray<CompactionNotice> =>
  [
    ...COMPACTION_FIELDS.flatMap(({ field }) => {
      const refusal = state.refusals[field];
      return refusal === undefined ? [] : [{ tone: "error" as const, text: refusal }];
    }),
    ...notices,
  ].filter((message, index, all) => all.findIndex(({ text }) => text === message.text) === index);
