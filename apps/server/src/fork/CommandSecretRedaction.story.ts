import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";

const TOKEN = "q9Vb3Kx7LmN2pR8sT4uW6yZ1aC5eG0hJ-_kMnOpQrSt";
const SECRET = "4f1c2b8e9d7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c";

const envOutput = (lines: ReadonlyArray<string>) =>
  [
    "T3CODE_THREAD_ID=thread-123",
    "T3_ACP_MCP_ENDPOINT=http://127.0.0.1:43123/mcp",
    ...lines,
    "T3_ACP_MCP_NODE=/usr/bin/node",
  ].join("\n");

const commandOutputs = (items: ReadonlyArray<OrchestrationV2TurnItem>, id: string) =>
  items.flatMap((item) =>
    item.id === id && item.type === "command_execution"
      ? [{ input: item.input, output: item.output }]
      : [],
  );

describe("Fork: command secrets never reach stored tool results", () => {
  const story = Story.make({ name: "command-secret-redaction" });

  it.effect("redacts streaming and completed command items before they are stored", () => {
    const t1 = Thread.ref("command-secret-redaction");
    const partial = envOutput([`T3_ACP_MCP_AUTHORIZATION=Bearer ${TOKEN}`]);
    const completed = `${partial}\nlocal-backend --instance-secret=${SECRET} --port 3210`;
    const expectedPartial = envOutput(["T3_ACP_MCP_AUTHORIZATION=Bearer [redacted]"]);
    const expectedCompleted = `${expectedPartial}\nlocal-backend --instance-secret=[redacted] --port 3210`;
    return story(
      Story.runningTurn(t1, "dump env"),
      Story.emit(
        Provider.turnItem(t1, {
          id: "env-grep",
          type: "command_execution",
          status: "running",
          input: `env | grep T3; convex-local-backend --instance-secret ${SECRET}`,
          output: partial,
        }),
      ),
      Story.emit(
        Provider.turnItem(t1, {
          id: "env-grep",
          type: "command_execution",
          status: "completed",
          input: `env | grep T3; convex-local-backend --instance-secret ${SECRET}`,
          output: completed,
          exitCode: 0,
        }),
      ),
      Story.emit(
        Provider.turnItem(t1, {
          id: "plain",
          type: "command_execution",
          status: "completed",
          input: "ls -la",
          output: "total 0\nBearer tokens are documented in README.md",
          exitCode: 0,
        }),
      ),
      Story.events(t1, (events) => {
        const stored = events.flatMap((event) =>
          event.type === "turn-item.updated" ? [event.payload] : [],
        );
        assert.deepEqual(commandOutputs(stored, "env-grep"), [
          {
            input: "env | grep T3; convex-local-backend --instance-secret [redacted]",
            output: expectedPartial,
          },
          {
            input: "env | grep T3; convex-local-backend --instance-secret [redacted]",
            output: expectedCompleted,
          },
        ]);
        const serialized = JSON.stringify(events);
        assert.notInclude(serialized, TOKEN);
        assert.notInclude(serialized, SECRET);
      }),
      Story.projection(t1, (projection) => {
        assert.deepEqual(commandOutputs(projection.turnItems, "env-grep"), [
          {
            input: "env | grep T3; convex-local-backend --instance-secret [redacted]",
            output: expectedCompleted,
          },
        ]);
        assert.deepEqual(commandOutputs(projection.turnItems, "plain"), [
          { input: "ls -la", output: "total 0\nBearer tokens are documented in README.md" },
        ]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });
});
