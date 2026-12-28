/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type BoatPhase,
  boatPhase,
  type BoatTemplate,
  type BoatThreadView,
  FORK_BOAT_RPC_SCOPES,
  FORK_BOAT_WS_METHODS,
} from "@t3tools/contracts/fork/boat";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { scopeThreadRef } from "../../environment/scoped.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../../state/runtime.ts";
import type { EnvironmentThreadShell } from "../../state/shell.ts";

type BoatThreadShell = Pick<EnvironmentThreadShell, "worktreePath" | "latestRun">;

/** The scope a box's actions need, as the server enforces it. */
export const BOAT_ACTION_SCOPE = FORK_BOAT_RPC_SCOPES[FORK_BOAT_WS_METHODS.startBox];

const STALE_MS = 60_000;

// The launch and each turn can change the box; other shell changes do not.
const boxSignal = (shell: BoatThreadShell | null) =>
  shell === null
    ? null
    : JSON.stringify([
        shell.worktreePath,
        shell.latestRun?.runId ?? null,
        shell.latestRun?.startedAt ?? null,
        shell.latestRun?.completedAt ?? null,
      ]);

/** Boat on each environment: what a project can start with, and a thread's box as `lim-boat` sees it. */
export function createForkBoatEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  sources: {
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<BoatThreadShell | null>;
  },
) {
  return {
    /** Cheap, so a composer can ask it before it lists Boat at all. */
    availability: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-boat:availability",
      tag: FORK_BOAT_WS_METHODS.getAvailability,
      staleTimeMs: 5 * STALE_MS,
      idleTtlMs: 5 * STALE_MS,
    }),
    preflight: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-boat:preflight",
      tag: FORK_BOAT_WS_METHODS.preflightProject,
      staleTimeMs: STALE_MS,
      idleTtlMs: 5 * STALE_MS,
    }),
    thread: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-boat:thread",
      tag: FORK_BOAT_WS_METHODS.getThreadStatus,
      staleTimeMs: STALE_MS,
      idleTtlMs: STALE_MS,
      refreshTrigger: ({ environmentId, input }) => {
        const shell = sources.threadShellAtom(scopeThreadRef(environmentId, input.threadId));
        return Atom.make((get) => boxSignal(get(shell)));
      },
    }),
    startBox: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-boat:start",
      tag: FORK_BOAT_WS_METHODS.startBox,
    }),
    extendBox: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-boat:extend",
      tag: FORK_BOAT_WS_METHODS.extendBox,
    }),
    bringBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-boat:back",
      tag: FORK_BOAT_WS_METHODS.bringBack,
    }),
    finishBox: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fork-boat:finish",
      tag: FORK_BOAT_WS_METHODS.finishBox,
    }),
  };
}

export const BOAT_PHASE_LABELS: Readonly<Record<BoatPhase, string>> = {
  starting: "Starting…",
  "setup-running": "Setup running…",
  unknown: "Could not check",
  "never-started": "Did not start",
  gone: "No box",
  "setup-failed": "Setup failed",
  stopping: "Stopping…",
  stopped: "Stopped",
  usable: "Running",
  pending: "Getting ready…",
};

/** The box is on its way to another phase by itself, so it is worth asking again soon. */
export const boatPhaseIsMoving = (phase: BoatPhase) =>
  phase === "starting" || phase === "setup-running" || phase === "stopping" || phase === "pending";

export const boatPhaseIsStopped = (phase: BoatPhase) => phase === "stopping" || phase === "stopped";

/** Boat also stops a box by itself, so `stopped` never means that its results are back. */
export const BOAT_STOPPED_NOTE =
  "The box is stopped and Boat keeps its disk. It may still hold results that were not returned here, because boxes also stop by themselves. To get them, wake the box, then choose Finish & stop.";
export const BOAT_DISCARD_NOTE =
  "Once you are sure you need nothing from the box, run lim-boat finish --discard in the worktree to delete it for good.";
/** `lim-boat finish` writes the box's files here before it can still refuse to stop the box. */
export const BOAT_INCOMPLETE_NOTE =
  "This did not complete, so the box and its worktree both stay. It may already have written files from the box here, so check the worktree's changes first. Then do what lim-boat says, such as resolving a conflict or ending a command that still runs on the box, and try again.";

/**
 * What `lim-boat start` would do for the thread now. A deleted box has none: another start would
 * create, and bill, a new one, so it is never offered as a way to wake the old.
 */
export const boatStartAction = (
  view: BoatThreadView,
): { readonly label: string; readonly hint: string | null } | null => {
  if (view.starting) return null;
  switch (boatPhase(view)) {
    case "setup-running":
      // `lim-boat` reports the setup as it last saw it, so one that was cut off reads as running.
      return {
        label: "Resume setup",
        hint: "Waits for the setup that runs on this box, or runs it again if it was cut off.",
      };
    case "stopped":
      return { label: "Wake box", hint: null };
    case "setup-failed":
      return { label: "Retry setup", hint: "Runs the template's setup again on this box." };
    case "never-started":
      return {
        label: "Retry start",
        hint: "Creates this thread's Boat box with the template it was given.",
      };
    default:
      return null;
  }
};

/** The template a draft shows, and starts with, before the user picks another. */
export const defaultBoatTemplate = (templates: ReadonlyArray<BoatTemplate>) =>
  templates.find((template) => template.default === true) ?? templates[0];

/** What people read for a template. `lim-boat` from before labels has only the id. */
export const boatTemplateLabel = (template: BoatTemplate) => template.label || template.id;

/** What the box was made from. Without a box, only the thread still knows. */
export const boatTemplateOf = (view: BoatThreadView) =>
  view.status?.template ?? view.binding?.templateId ?? null;
