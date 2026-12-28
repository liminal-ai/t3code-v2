/**
 * Which model may write a thread's catch-up. The prompt holds the whole conversation, so it goes
 * only where the conversation already is: the same provider instance, and on it only a model that
 * the same company hosts. An instance can also carry models of the user's own, such as a local
 * one beside Codex's, and nothing in a slug proves who serves an unknown model.
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";

const HOSTED_FAMILIES = ["gpt", "claude", "gemini"] as const;

const splitSlug = (slug: string) => {
  const end = slug.lastIndexOf("/") + 1;
  return { host: slug.slice(0, end), name: slug.slice(end).toLowerCase() };
};

/** `gpt` for `gpt-6-luna`. Undefined for any model that only its exact slug may stand for. */
const hostedFamily = (slug: string, isCustom: (slug: string) => boolean) => {
  const { name } = splitSlug(slug);
  return isCustom(slug) || name.endsWith("-local")
    ? undefined
    : HOSTED_FAMILIES.find((family) => name.startsWith(`${family}-`));
};

/** Whether text meant for `model` may go to `candidate`, on the same provider instance. */
export const mayStandInFor = (
  candidate: string,
  model: string,
  isCustom: (slug: string) => boolean,
): boolean => {
  if (candidate === model) return true;
  const family = hostedFamily(model, isCustom);
  return (
    family !== undefined &&
    family === hostedFamily(candidate, isCustom) &&
    splitSlug(candidate).host === splitSlug(model).host
  );
};

/** Tells the models the user added to an instance from the ones its provider lists. */
export const customModelsOf = (
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
) => {
  const config = settings.providerInstances[instanceId]?.config as
    | { readonly customModels?: unknown }
    | undefined;
  const slugs = new Set(readCustomModelEntries(config?.customModels).map(({ slug }) => slug));
  return (slug: string) => slugs.has(slug);
};

/**
 * The model that writes a thread's catch-up: the text generation model, else the instance's usual
 * one for short texts, when it may stand in for the model the thread last ran on, else that model
 * itself. Null when the project turns the instance off, or the thread never named a model on it.
 */
export const catchUpModelSelection = (
  settings: ServerSettings,
  thread: Pick<OrchestrationV2AppThread, "providerInstanceId" | "modelSelection" | "projectId">,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "modelSelection" | "ordinal" | "startedAt">> = [],
): ModelSelection | null => {
  const instanceId = thread.providerInstanceId;
  if (!resolveProjectProviderInstanceEnabled(settings, thread.projectId, instanceId)) return null;
  // The picker can already name a model, or a provider, that has not seen the conversation.
  const lastRun = runs
    .filter((run) => run.startedAt !== null && run.modelSelection.instanceId === instanceId)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  const own =
    lastRun?.modelSelection ??
    (thread.modelSelection.instanceId === instanceId ? thread.modelSelection : null);
  if (own === null) return null;
  const isCustom = customModelsOf(settings, instanceId);
  const configured = settings.textGenerationModelSelection;
  const modest =
    configured.instanceId === instanceId && mayStandInFor(configured.model, own.model, isCustom)
      ? configured
      : fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (candidate, _driver, model) =>
            candidate === instanceId && mayStandInFor(model, own.model, isCustom),
          { defaultModelSelection: settings.defaultModelSelection },
        );
  return modest ?? own;
};
