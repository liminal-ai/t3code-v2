import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { REDACTED, redactCommandSecrets, redactTurnItemSecrets } from "./CommandSecretRedaction.ts";

const TOKEN = "q9Vb3Kx7LmN2pR8sT4uW6yZ1aC5eG0hJ-_kMnOpQrSt";
const SECRET = "4f1c2b8e9d7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c";

describe("redactCommandSecrets", () => {
  it.each([
    [
      "env",
      `T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN}`,
      "T3_ACP_MCP_AUTHORIZATION=Bearer [redacted]",
    ],
    [
      "export -p",
      `declare -x T3_ACP_MCP_AUTHORIZATION="Bearer ${TOKEN}"`,
      'declare -x T3_ACP_MCP_AUTHORIZATION="Bearer [redacted]"',
    ],
    [
      "set",
      `T3_ACP_MCP_AUTHORIZATION='Bearer ${TOKEN}'`,
      "T3_ACP_MCP_AUTHORIZATION='Bearer [redacted]'",
    ],
    [
      "JSON",
      `{"T3_ACP_MCP_AUTHORIZATION": "Bearer ${TOKEN}"}`,
      '{"T3_ACP_MCP_AUTHORIZATION": "Bearer [redacted]"}',
    ],
    [
      "escaped JSON",
      `"{\\"T3_ACP_MCP_AUTHORIZATION\\":\\"Bearer ${TOKEN}\\"}"`,
      '"{\\"T3_ACP_MCP_AUTHORIZATION\\":\\"Bearer [redacted]\\"}"',
    ],
    [
      "PowerShell env table",
      `t3_acp_mcp_authorization       Bearer ${TOKEN}`,
      "t3_acp_mcp_authorization       Bearer [redacted]",
    ],
    [
      "/proc environ",
      `PATH=/bin\0T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN}\0HOME=/root`,
      "PATH=/bin\0T3_ACP_MCP_AUTHORIZATION=Bearer [redacted]\0HOME=/root",
    ],
    [
      "--instance-secret value",
      `convex-local-backend --instance-secret ${SECRET} --port 3210`,
      "convex-local-backend --instance-secret [redacted] --port 3210",
    ],
    [
      "--instance-secret=value",
      `convex-local-backend --instance-secret=${SECRET}`,
      "convex-local-backend --instance-secret=[redacted]",
    ],
    [
      "quoted --instance-secret",
      `local-backend --instance-secret "${SECRET}" && x --instance-secret='${SECRET}'`,
      `local-backend --instance-secret "[redacted]" && x --instance-secret='[redacted]'`,
    ],
    [
      "ps output",
      `lee 4242 0.3 /opt/convex/convex-local-backend --instance-name membase --instance-secret ${SECRET}\nlee 4243 0.0 grep convex`,
      "lee 4242 0.3 /opt/convex/convex-local-backend --instance-name membase --instance-secret [redacted]\nlee 4243 0.0 grep convex",
    ],
  ])("redacts %s", (_shape, text, expected) => {
    assert.equal(redactCommandSecrets(text), expected);
  });

  it("redacts the live token wherever it appears", () => {
    assert.equal(
      redactCommandSecrets(`Bearer ${TOKEN}\n${TOKEN}`, [TOKEN]),
      `Bearer ${REDACTED}\n${REDACTED}`,
    );
  });

  it("redacts a live token cut off at the end of a streamed update", () => {
    assert.equal(
      redactCommandSecrets(`Bearer ${TOKEN.slice(0, -1)}`, [TOKEN]),
      `Bearer ${REDACTED}`,
    );
    assert.equal(
      redactCommandSecrets(`Bearer ${TOKEN.slice(0, 8)}`, [TOKEN]),
      `Bearer ${REDACTED}`,
    );
    for (const text of [
      `Bearer ${TOKEN.slice(0, 7)}`,
      `Bearer ${TOKEN.slice(0, 20)}\nnext line`,
      `Bearer ${TOKEN.slice(1, 20)}`,
    ]) {
      assert.equal(redactCommandSecrets(text, [TOKEN]), text);
    }
  });

  it("leaves other variables and normal output alone", () => {
    const text = [
      "T3CODE_THREAD_ID=thread-123",
      "T3_ACP_MCP_ENDPOINT=http://127.0.0.1:43123/mcp",
      "T3_ACP_MCP_NODE=/usr/bin/node",
      "printenv T3_ACP_MCP_AUTHORIZATION | wc -c",
      'export T3_ACP_MCP_AUTHORIZATION="$SAVED"',
      "Authorization: Bearer some-other-service-token",
      "convex-local-backend --instance-name membase --port 3210",
      "local-backend --help: --instance-secret <INSTANCE_SECRET> --port <PORT>",
    ].join("\n");
    assert.equal(
      redactCommandSecrets(text, [TOKEN]),
      text.replace("<INSTANCE_SECRET>", "[redacted]"),
    );
    assert.equal(
      redactCommandSecrets("--instance-secret --port 3210"),
      "--instance-secret --port 3210",
    );
    for (const empty of [
      "T3_ACP_MCP_AUTHORIZATION=",
      "T3_ACP_MCP_AUTHORIZATION=Bearer \nHOME=/root",
      "local-backend --instance-secret\nnext line",
      "local-backend --instance-secret=\nnext line",
    ]) {
      assert.equal(redactCommandSecrets(empty), empty);
    }
  });

  it("redacts every occurrence on a line", () => {
    assert.equal(
      redactCommandSecrets(
        `T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN} T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN} --instance-secret ${SECRET} --instance-secret=${SECRET}`,
      ),
      "T3_ACP_MCP_AUTHORIZATION=Bearer [redacted] T3_ACP_MCP_AUTHORIZATION=Bearer [redacted] --instance-secret [redacted] --instance-secret=[redacted]",
    );
  });
});

const now = DateTime.makeUnsafe("2026-12-12T00:00:00.000Z");
const threadId = ThreadId.make("thread-command-secret");
const baseFields = {
  threadId,
  runId: RunId.make("run-command-secret"),
  nodeId: null,
  providerThreadId: ProviderThreadId.make("provider-thread-command-secret"),
  providerTurnId: ProviderTurnId.make("provider-turn-command-secret"),
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  status: "completed",
} as const;

describe("redactTurnItemSecrets", () => {
  it("redacts command input and output and dynamic tool output, and keeps unchanged items", () => {
    const command: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("command"),
      type: "command_execution",
      input: `convex-local-backend --instance-secret=${SECRET}`,
      output: `T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN}`,
    };
    const redactedCommand = redactTurnItemSecrets(command);
    assert.deepEqual(redactedCommand, {
      ...command,
      input: "convex-local-backend --instance-secret=[redacted]",
      output: "T3_ACP_MCP_AUTHORIZATION=Bearer [redacted]",
    });
    assert.strictEqual(redactedCommand.startedAt, now);

    const tool: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("tool"),
      type: "dynamic_tool",
      toolName: "terminal",
      input: { command: "printenv T3_ACP_MCP_AUTHORIZATION" },
      output: { content: [{ type: "text", text: `Bearer ${TOKEN}\n` }], exitCode: 0 },
    };
    assert.deepEqual(redactTurnItemSecrets(tool, [TOKEN]), {
      ...tool,
      output: { content: [{ type: "text", text: "Bearer [redacted]\n" }], exitCode: 0 },
    });

    const plain: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("plain"),
      type: "command_execution",
      input: "ls",
      output: "README.md",
    };
    assert.strictEqual(redactTurnItemSecrets(plain, [TOKEN]), plain);

    const answer: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("answer"),
      type: "assistant_message",
      messageId: MessageId.make("message-answer"),
      text: `T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN}`,
      streaming: false,
    };
    assert.strictEqual(redactTurnItemSecrets(answer, [TOKEN]), answer);
  });
});

const layerDatabase = SqlitePersistence.layerMemory;
const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerDatabase),
);
const layerIngestor = ProviderEventIngestor.layer.pipe(
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      EventSink.layer.pipe(Layer.provide(Layer.mergeAll(layerStores, layerDatabase))),
      layerStores,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "command-secret-" })),
      ),
      ProviderInstanceRegistry.layerEmpty,
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const instanceId = ProviderInstanceId.make("antigravity");

const ingestWithLiveBearer = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    yield* sessions.set({
      environmentId: EnvironmentId.make("env-command-secret"),
      threadId,
      providerSessionId: "provider-session-command-secret",
      providerInstanceId: instanceId,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: `Bearer ${TOKEN}`,
      browserToolsAvailable: false,
    });
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const store = yield* EventStore.EventStoreV2;
    const stored: Array<OrchestrationV2TurnItem> = [];
    for (const turnItem of turnItems) {
      const events = yield* ingestor.normalize({
        providerSessionId: ProviderSessionId.make("provider-session-command-secret"),
        providerInstanceId: instanceId,
        threadId,
        event: {
          type: "turn_item.updated",
          driver: ProviderDriverKind.make("antigravity"),
          turnItem,
        },
      });
      for (const { event } of yield* store.append({ events })) {
        if (event.type === "turn-item.updated") stored.push(event.payload);
      }
    }
    return stored;
  }).pipe(Effect.provide(layerIngestor));

describe("ProviderEventIngestor redacts the thread's live MCP bearer", () => {
  it.effect("stores a command that prints the bearer without its variable name redacted", () =>
    Effect.gen(function* () {
      const turnItem: OrchestrationV2TurnItem = {
        ...baseFields,
        id: TurnItemId.make("echo-token"),
        type: "command_execution",
        input: 'echo "$T3_ACP_MCP_AUTHORIZATION"',
        output: `Bearer ${TOKEN}\n`,
      };
      assert.deepEqual(yield* ingestWithLiveBearer([turnItem]), [
        { ...turnItem, output: "Bearer [redacted]\n" },
      ]);
    }),
  );

  it.effect("stores no part of a bearer split across streamed updates", () =>
    Effect.gen(function* () {
      const running: OrchestrationV2TurnItem = {
        ...baseFields,
        id: TurnItemId.make("split-token"),
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "printenv T3_ACP_MCP_AUTHORIZATION",
        output: `Bearer ${TOKEN.slice(0, -1)}`,
      };
      const completed: OrchestrationV2TurnItem = {
        ...running,
        status: "completed",
        completedAt: now,
        output: `Bearer ${TOKEN}\n`,
      };
      const stored = yield* ingestWithLiveBearer([running, completed]);
      assert.deepEqual(
        stored.map((item) => (item.type === "command_execution" ? item.output : null)),
        ["Bearer [redacted]", "Bearer [redacted]\n"],
      );
      const serialized = JSON.stringify(stored);
      for (let length = 8; length <= TOKEN.length; length++) {
        assert.notInclude(serialized, TOKEN.slice(0, length));
      }
    }),
  );
});
