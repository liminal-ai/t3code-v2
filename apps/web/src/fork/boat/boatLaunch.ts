import { boatTemplateLabel, defaultBoatTemplate } from "@t3tools/client-runtime/fork/boat";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  BOAT_LAUNCH_FAILED,
  BOAT_NEVER_STARTED,
  type BoatLaunch,
  boatSettlesError,
} from "@t3tools/contracts/fork/boat";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useThreadShell } from "../../state/entities";
import { forkBoat } from "../../state/forkBoat";
import { useEnvironmentQuery } from "../../state/query";
import type { BoatDraftChoice } from "./boatDraft";

export const BOAT_LABEL = "Boat";
export const BOAT_NEEDS_WORKTREE =
  "Boat needs a new worktree of a project that is a single Git repository. Pick another workspace to send this here.";

const preflightAtom = (environmentId: EnvironmentId, projectId: ProjectId) =>
  forkBoat.preflight({ environmentId, input: { projectId } });

/** A new thread's Boat option in the workspace menus. */
export interface BoatLaunchControl {
  readonly projectRef: ScopedProjectRef;
  readonly selected: boolean;
  readonly templateId: string | undefined;
  readonly choose: (templateId?: string) => void;
  readonly clear: () => void;
}

/**
 * Null where Boat is not on offer, such as on a machine without `lim-boat`. A draft that already
 * chose it keeps showing it.
 */
export function useBoatLaunchControl(input: {
  readonly projectRef: ScopedProjectRef;
  readonly draftTarget: ComposerThreadTarget;
  readonly offered: boolean;
  readonly onEnvModeChange: (mode: "local" | "worktree") => void;
}): BoatLaunchControl | null {
  const { projectRef, draftTarget, offered, onEnvModeChange } = input;
  const choice = useComposerDraftStore((store) => store.getDraftThread(draftTarget)?.boat);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const { data } = useEnvironmentQuery(
    offered ? forkBoat.availability({ environmentId: projectRef.environmentId, input: {} }) : null,
  );
  if (data?.installed !== true && choice === undefined) return null;
  return {
    projectRef,
    selected: choice !== undefined,
    templateId: choice?.templateId,
    choose: (templateId) => {
      // A Boat thread is a new worktree thread first, with the same base branch and origin rules.
      if (choice === undefined) onEnvModeChange("worktree");
      setDraftThreadContext(draftTarget, { boat: templateId === undefined ? {} : { templateId } });
    },
    clear: () => {
      if (choice !== undefined) setDraftThreadContext(draftTarget, { boat: null });
    },
  };
}

/** Whether the project can start on Boat. Reading it starts no box; mount it only once it is asked. */
export function useBoatPreflight(projectRef: ScopedProjectRef) {
  const query = useEnvironmentQuery(preflightAtom(projectRef.environmentId, projectRef.projectId));
  return {
    templates: query.data?.templates ?? [],
    refused: query.data?.refused ?? (query.data === null ? query.error : null),
    checking: query.data === null && query.error === null,
  };
}

/** A template by its label, or by its id where `lim-boat` no longer lists it. */
export function useBoatTemplateName(threadRef: ScopedThreadRef, templateId: string | null) {
  const projectId = useThreadShell(threadRef)?.projectId;
  const { data } = useEnvironmentQuery(
    templateId === null || projectId === undefined
      ? null
      : preflightAtom(threadRef.environmentId, projectId),
  );
  const template = data?.templates.find((candidate) => candidate.id === templateId);
  return template === undefined ? templateId : boatTemplateLabel(template);
}

/** What a send asks the server for: the template on screen, so the box is the one the user saw. */
export function readBoatLaunch(
  projectRef: ScopedProjectRef,
  choice: BoatDraftChoice | undefined,
): BoatLaunch | undefined {
  if (choice === undefined) return undefined;
  const preflight = AsyncResult.getOrElse(
    appAtomRegistry.get(preflightAtom(projectRef.environmentId, projectRef.projectId)),
    () => null,
  );
  const templateId = choice.templateId ?? defaultBoatTemplate(preflight?.templates ?? [])?.id;
  return { enabled: true, ...(templateId === undefined ? {} : { templateId }) };
}

/** Whether a started thread runs its commands on Boat. Only a worktree thread can. */
export function useThreadOnBoat(threadRef: ScopedThreadRef, worktreePath: string | null): boolean {
  const { data } = useEnvironmentQuery(
    worktreePath === null
      ? null
      : forkBoat.thread({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
  );
  return data?.binding != null;
}

/** A thread's error, until a start of its Boat box settles it. The app keeps one until a send. */
export function useStandingThreadError(
  threadRef: ScopedThreadRef,
  error: string | null,
): string | null {
  const isBoatError =
    error !== null && (error.includes(BOAT_NEVER_STARTED) || error.startsWith(BOAT_LAUNCH_FAILED));
  const { data } = useEnvironmentQuery(
    isBoatError
      ? forkBoat.thread({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
  return isBoatError && data !== null && boatSettlesError(error, data) ? null : error;
}
