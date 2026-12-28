import { BoatTemplateId } from "@t3tools/contracts/fork/boat";
import * as Schema from "effect/Schema";

/** "Run this new thread on Boat", on a composer draft. Without a template, the default is used. */
export const BoatDraftChoice = Schema.Struct({
  templateId: Schema.optionalKey(BoatTemplateId),
});
export type BoatDraftChoice = typeof BoatDraftChoice.Type;

export const isBoatDraftChoice = Schema.is(BoatDraftChoice);

export const sameBoatDraftChoice = (
  left: BoatDraftChoice | undefined,
  right: BoatDraftChoice | undefined,
) =>
  left === right ||
  (left !== undefined && right !== undefined && left.templateId === right.templateId);

/** A box serves one new worktree of one project, so any other workspace drops the choice. */
export const nextBoatDraftChoice = (input: {
  readonly existing: BoatDraftChoice | undefined;
  readonly chosen?: BoatDraftChoice | null | undefined;
  readonly projectChanged: boolean;
  readonly envMode: "local" | "worktree";
  readonly worktreePath: string | null;
}): BoatDraftChoice | undefined => {
  if (input.envMode !== "worktree" || input.worktreePath !== null) return undefined;
  if (input.chosen !== undefined) return input.chosen ?? undefined;
  return input.projectChanged ? undefined : input.existing;
};
