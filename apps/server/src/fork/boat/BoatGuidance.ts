import type { BoatBinding } from "@t3tools/contracts/fork/boat";

/** Box and template ids come from a CLI's output; keep each one word that cannot close the block. */
const word = (value: string) => value.replaceAll(/[^\w.:-]/g, "");

const boxLine = ({ boxId, templateId }: BoatBinding) =>
  `Its box: ${word(boxId ?? "")}${templateId === undefined ? "" : `, template ${word(templateId)}`}. \`lim-boat start\` wakes or reconnects to it; never pass --template.`;

/**
 * What an agent on a Boat thread is told at every start and resume, whatever its provider. It
 * changes only with the binding, so a resumed conversation keeps its prompt cache.
 */
export const boatGuidance = (input: {
  readonly binding: BoatBinding;
  readonly bin: string;
  readonly skill: string;
}): string =>
  [
    "<boat_vm>",
    "This worktree's box, a Boat VM, only runs commands. Edit, stage, commit, push and open PRs only here in the worktree.",
    `Run every install, build, typecheck, test, Docker command and dev server on the box, from here: \`${input.bin} run -- <command>\`, written \`lim-boat\` below. Read ${input.skill} before the first one.`,
    boxLine(input.binding),
    "`lim-boat back` writes files the box changed into this working tree and never moves your branch. Review them before you commit, and make no commits on the box.",
    "When `lim-boat` fails, never run that work here instead. Exit 122 (stopped) or 117 (setup failed): `lim-boat start`. Exit 121 (no box): ask the user first, because a start would create and bill a new one. Otherwise do what its error says, or stop and report it.",
    "Send the box no secrets, logins or production data, and never call the `boat` CLI or API yourself. Only the user may discard a box.",
    "</boat_vm>",
  ].join("\n");
