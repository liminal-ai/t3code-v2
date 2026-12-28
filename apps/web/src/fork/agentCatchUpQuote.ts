import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AgentCatchUp, AgentCatchUpDecision } from "@t3tools/contracts/fork/agentCatchUp";
import type { TimestampFormat } from "@t3tools/contracts/settings";

import { useComposerDraftStore } from "../composerDraftStore";
import { formatShortTimestamp } from "../timestampFormat";

/** Words of a catch-up as they were on screen, and the catch-up that held them. */
export interface AgentCatchUpQuote {
  readonly catchUp: Pick<AgentCatchUp, "generatedAt" | "model" | "throughAt">;
  /** The parts of it they come from, such as `Waiting for you`. */
  readonly part: string;
  readonly text: string;
}

/** A decision's own words, in the order its card shows them. */
export function decisionText(decision: AgentCatchUpDecision): string {
  return [
    decision.subject,
    decision.question,
    decision.whyItMatters,
    ...decision.options.map((option) => `- ${option}`),
    decision.recommendation && `Recommendation: ${decision.recommendation}`,
    decision.consequence && `Consequence: ${decision.consequence}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Whose words a quote is, in one short line. Neither the agent nor the user wrote them. */
export function quoteByline(
  { catchUp, part }: AgentCatchUpQuote,
  timestampFormat: TimestampFormat,
): { readonly author: string; readonly rest: string } {
  const day = (time: string) =>
    new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const { generatedAt, throughAt } = catchUp;
  const written =
    generatedAt &&
    `written ${day(generatedAt)}, ${formatShortTimestamp(generatedAt, timestampFormat)}`;
  const through =
    throughAt &&
    `through ${generatedAt && day(generatedAt) === day(throughAt) ? "" : `${day(throughAt)}, `}${formatShortTimestamp(throughAt, timestampFormat)}`;
  return {
    author: `Generated catch-up${catchUp.model ? ` by ${catchUp.model}` : ""}`,
    rest: [part, [written, through].filter(Boolean).join(", ")].filter(Boolean).join(" · "),
  };
}

/** A Markdown quote with its byline inside it, and the user's comment under it as their own words. */
export function formatCatchUpQuote(
  quote: AgentCatchUpQuote,
  comment: string,
  timestampFormat: TimestampFormat,
): string {
  const { author, rest } = quoteByline(quote, timestampFormat);
  // The composer draws one quote only while each line starts the same, so blank ones keep the space.
  const quoted = [`**${author}** · ${rest}`, "", ...quote.text.split("\n")]
    .map((line) => `> ${line}`)
    .join("\n");
  // Without a comment, the draft ends on a line below the quote for the user to write on.
  return `${quoted}\n\n${comment.trim()}`;
}

/** `draft` as it was, with `addition` below it. */
function appendToDraft(draft: string, addition: string): string {
  if (draft.trim() === "") return addition;
  const gap = "\n".repeat(Math.max(0, 2 - (/\n*$/u.exec(draft)?.[0].length ?? 0)));
  return `${draft}${gap}${addition}`;
}

/**
 * Adds the quote to the end of the unsent message of the thread it is about, whichever thread is
 * on screen. False when no draft could take it.
 */
export function addQuoteToDraft(threadRef: ScopedThreadRef, quote: string): boolean {
  const drafts = useComposerDraftStore.getState();
  const before = drafts.getComposerDraft(threadRef)?.prompt ?? "";
  const after = appendToDraft(before, quote);
  drafts.setPrompt(threadRef, after);
  return drafts.getComposerDraft(threadRef)?.prompt === after;
}
