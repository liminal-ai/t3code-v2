/**
 * Which model may write a thread's catch-up. The prompt holds the whole conversation, so it stays
 * on the thread's provider instance, and with the company that hosts the thread's model. A slug
 * proves no host, since a user can add a local model of any name: only what the provider lists as
 * its own counts, and any other thread keeps its exact model.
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
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";

/**
 * Why no model may write a catch-up. The service shows a failure only in words it recognizes, so
 * nothing here names what a provider or the user wrote.
 */
export const CATCH_UP_REFUSALS = {
  "provider-off":
    "This agent's provider is turned off, and T3 Code sends the conversation to no other.",
  "model-not-listed":
    "This agent's provider does not list its model right now, and T3 Code sends the conversation to no other.",
  "model-unavailable":
    "This agent's own model cannot write a catch-up right now, and T3 Code sends the conversation nowhere else.",
} as const;

const HOSTED_FAMILIES = ["gpt", "claude", "gemini"] as const;

/** What one provider instance offers now, by exact slug. */
export interface ModelCatalog {
  /** The instance can be asked for it, a model of the user's own included. */
  readonly offers: (slug: string) => boolean;
  /** It comes with the provider. The user never added it. */
  readonly isBuiltIn: (slug: string) => boolean;
}

export const modelCatalogOf = (
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
): ModelCatalog => {
  const config = settings.providerInstances[instanceId]?.config as
    | { readonly customModels?: unknown }
    | undefined;
  // A managed Codex does not report the models the user added to it.
  const added = new Set(readCustomModelEntries(config?.customModels).map(({ slug }) => slug));
  const builtIn = new Set(
    models.flatMap(({ slug, isCustom }) => (isCustom || added.has(slug) ? [] : [slug])),
  );
  return {
    offers: (slug) => added.has(slug) || models.some((model) => model.slug === slug),
    isBuiltIn: (slug) => builtIn.has(slug),
  };
};

const splitSlug = (slug: string) => {
  const end = slug.lastIndexOf("/") + 1;
  return { host: slug.slice(0, end), name: slug.slice(end).toLowerCase() };
};

/** `gpt` for a built-in `gpt-6-luna`. Undefined for a model that only its exact slug stands for. */
const hostedFamily = (slug: string, catalog: ModelCatalog) => {
  const { name } = splitSlug(slug);
  return !catalog.isBuiltIn(slug) || name.endsWith("-local")
    ? undefined
    : HOSTED_FAMILIES.find((family) => name.startsWith(`${family}-`));
};

/** Whether text meant for `model` may go to `candidate`, on the instance of the catalog. */
export const mayStandInFor = (candidate: string, model: string, catalog: ModelCatalog): boolean => {
  if (candidate === model) return true;
  const family = hostedFamily(model, catalog);
  return (
    family !== undefined &&
    family === hostedFamily(candidate, catalog) &&
    splitSlug(candidate).host === splitSlug(model).host
  );
};

/**
 * The model that writes a thread's catch-up: the text generation model, else the instance's usual
 * one for short texts, when it may stand in for the model the thread last ran on, else that model
 * itself. Null when the project turns the instance off, or the thread never named a model on it.
 */
export const catchUpModelSelection = (
  settings: ServerSettings,
  thread: Pick<OrchestrationV2AppThread, "providerInstanceId" | "modelSelection" | "projectId">,
  /** What the thread's provider instance lists now. Empty when nobody knows. */
  models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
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
  const catalog = modelCatalogOf(settings, instanceId, models);
  const configured = settings.textGenerationModelSelection;
  const modest =
    configured.instanceId === instanceId && mayStandInFor(configured.model, own.model, catalog)
      ? configured
      : fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (candidate, _driver, model) =>
            candidate === instanceId && mayStandInFor(model, own.model, catalog),
          { defaultModelSelection: settings.defaultModelSelection },
        );
  return modest ?? own;
};
