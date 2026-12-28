import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../apps/server/src/config.ts";
import {
  appThread,
  ordersThread,
  RETURN,
} from "../../apps/server/src/fork/agentCatchUp.testkit.ts";
import {
  buildAgentCatchUpPrompt,
  readCatchUpThread,
  toCatchUpBrief,
} from "../../apps/server/src/fork/agentCatchUpPrompt.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    provider: { type: "string", default: "claude" },
    home: { type: "string", default: "" },
    samples: { type: "string", default: "1" },
  },
});
const { out, model, provider } = values;
const samples = Number(values.samples);
if (!out || (provider !== "claude" && provider !== "codex") || !Number.isSafeInteger(samples)) {
  throw new Error(
    "Use --out <directory> [--provider claude|codex] [--model <slug>] [--home <provider home>] [--samples <count>].",
  );
}
const homePath = values.home;
const settingsInput = homePath ? { homePath } : {};
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-catchup-eval-" });
    const service = yield* provider === "claude"
      ? makeClaudeTextGeneration(yield* decodeClaudeSettings(settingsInput))
      : makeCodexTextGeneration(
          yield* decodeCodexSettings(settingsInput),
          undefined,
          Effect.succeed({
            version: null,
            models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
          }),
        );
    yield* fs.makeDirectory(out, { recursive: true });
    for (const leftOff of ["early", "later"] as const) {
      const records = ordersThread(leftOff);
      const thread = readCatchUpThread({
        createdAt: appThread.createdAt,
        runtimeRequests: [],
        ...records,
      });
      const prompt = buildAgentCatchUpPrompt({
        now: RETURN,
        shell: {
          title: appThread.title,
          status: "completed",
          pendingBackgroundTasks: [],
          goal: null,
        },
        thread,
        runtimeRequests: [],
        requestItems: [],
        carriedMessageIds: [],
      });
      yield* fs.writeFileString(path.join(out, `${leftOff}.prompt.txt`), prompt);
      for (let sample = 1; sample <= samples; sample++) {
        const startedAt = yield* Clock.currentTimeMillis;
        const generated = yield* service
          .generateAgentCatchUp({
            cwd,
            prompt,
            modelSelection: { instanceId: ProviderInstanceId.make(provider), model },
            responseTimeout: "90 seconds",
          })
          .pipe(Effect.result);
        const seconds = ((yield* Clock.currentTimeMillis) - startedAt) / 1000;
        const row = {
          leftOff,
          sample,
          model,
          seconds,
          promptChars: prompt.length,
          messages: thread.messages.length,
          ...(Result.isSuccess(generated)
            ? { brief: toCatchUpBrief(generated.success.output, thread.messages).brief }
            : { error: generated.failure.message }),
        };
        const name = `${leftOff}.${model.replaceAll("/", "_")}.${sample}.json`;
        yield* fs.writeFileString(path.join(out, name), `${yield* encodeJson(row)}\n`);
        yield* Effect.log(`${name}: ${"error" in row ? row.error : "written"} in ${seconds}s`);
      }
    }
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-catchup-eval-state-" }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
        ),
      ),
    ),
    Effect.scoped,
  ),
);
