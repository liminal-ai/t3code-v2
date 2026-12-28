import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";

import { catchUpModelSelection, customModelsOf, mayStandInFor } from "./agentCatchUpModel.ts";

const GLIMMER = "muse-glimmer-1.5-local";
const select = (instance: string, model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model,
});
const projectId = ProjectId.make("project:orders");
/** Codex with OpenAI's models, and one of the user's own that runs on their machine. */
const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("codex")]: {
      driver: ProviderDriverKind.make("codex"),
      config: { customModels: [{ slug: GLIMMER, name: "Muse Glimmer 1.5 (spark-2)" }] },
    },
    [ProviderInstanceId.make("claudeAgent")]: { driver: ProviderDriverKind.make("claudeAgent") },
    [ProviderInstanceId.make("cursor")]: {
      driver: ProviderDriverKind.make("cursor"),
      enabled: true,
    },
  },
};
const threadOn = (instance: string, model: string) => ({
  providerInstanceId: ProviderInstanceId.make(instance),
  modelSelection: select(instance, model),
  projectId,
});
const withWriter = (
  textGenerationModelSelection: ModelSelection,
  others: Partial<ServerSettings> = {},
): ServerSettings => ({ ...settings, ...others, textGenerationModelSelection });

describe("catchUpModelSelection", () => {
  it.each([
    ["the configured text model", "codex", "gpt-6.3-astra", "gpt-6-mini", "gpt-6-mini"],
    ["the usual small model", "claudeAgent", "claude-opus-5-5", null, "claude-haiku-5-5"],
  ])("uses %s of the thread's own provider", (_name, instance, model, configured, expected) => {
    const writer =
      configured === null ? select("codex", "gpt-6-luna") : select(instance, configured);
    assert.deepEqual(
      catchUpModelSelection(withWriter(writer), threadOn(instance, model)),
      select(instance, expected),
    );
  });

  it.each([
    ["claudeAgent", "claude-opus-5-5", select("codex", "gpt-6-luna")],
    ["codex", "gpt-6.3-astra", select("claudeAgent", "claude-haiku-5-5")],
    ["cursor", "grok-4.7", select("codex", "gpt-6-luna")],
  ])("keeps a thread on %s there, wherever text generation points", (instance, model, writer) => {
    assert.equal(
      catchUpModelSelection(withWriter(writer), threadOn(instance, model))?.instanceId,
      instance,
    );
  });

  it.each([
    ["the text model is OpenAI's", select("codex", "gpt-6-luna"), {}],
    ["the text model is on another provider", select("claudeAgent", "claude-haiku-5-5"), {}],
    [
      "the default for new threads is OpenAI's",
      select("codex", "gpt-6-luna"),
      { defaultModelSelection: select("codex", "gpt-6.3-astra") },
    ],
  ])("pins a thread on a local model to that model when %s", (_name, writer, others) => {
    const thread = threadOn("codex", GLIMMER);
    assert.deepEqual(
      catchUpModelSelection(withWriter(writer, others), thread),
      select("codex", GLIMMER),
    );
  });

  it("goes by the model that ran, not by one just picked", () => {
    const run = (ordinal: number, model: string, startedAt: DateTime.Utc | null) => ({
      ordinal,
      startedAt,
      modelSelection: select("codex", model),
    });
    const at = DateTime.makeUnsafe("2026-05-12T08:00:00Z");
    assert.deepEqual(
      catchUpModelSelection(
        withWriter(select("codex", "gpt-6-luna")),
        threadOn("codex", "gpt-6.3-astra"),
        [run(1, "gpt-6.3-astra", at), run(3, "gpt-6.3-astra", null), run(2, GLIMMER, at)],
      ),
      select("codex", GLIMMER),
    );
  });

  it("answers nothing for a provider the project turned off", () => {
    const off = withWriter(select("codex", "gpt-6-luna"), {
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
        },
      },
    });
    assert.isNull(catchUpModelSelection(off, threadOn("codex", "gpt-6.3-astra")));
  });
});

describe("mayStandInFor", () => {
  const isCustom = customModelsOf(
    {
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { customModels: [GLIMMER, "gpt-oss-mine"] },
        },
      },
    },
    ProviderInstanceId.make("codex"),
  );
  it.each([
    ["gpt-6-luna", "gpt-6.3-astra", true],
    ["claude-haiku-5-5", "claude-opus-5-5", true],
    ["anthropic/claude-haiku-5-5", "anthropic/claude-opus-5-5", true],
    [GLIMMER, GLIMMER, true],
    ["gpt-6-luna", GLIMMER, false],
    [GLIMMER, "gpt-6-luna", false],
    // Slugs that look like OpenAI's but are the user's own.
    ["gpt-6-luna", "gpt-oss-mine", false],
    ["gpt-oss-mine", "gpt-6-luna", false],
    ["gpt-6-luna", "gpt-oss-20b-local", false],
    ["claude-haiku-5-5", "gpt-6-luna", false],
    ["openrouter/gpt-6-luna", "openai/gpt-6-luna", false],
    // Nothing says who serves an unknown model.
    ["grok-4.7-mini", "grok-4.7", false],
  ])("%s for %s: %s", (candidate, model, expected) => {
    assert.equal(mayStandInFor(candidate, model, isCustom), expected);
  });
});
