/**
 * An ACP agent that says what a file holds, so a demo can show made-up words without a provider.
 * The file is its one argument: `model`, `replies` by the words they answer, and `catchUp`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const script = () => JSON.parse(NodeFS.readFileSync(process.argv[2], "utf8"));
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** T3 Code asks for a catch-up with its fields spelled out. No message in a demo names them. */
const wantsCatchUp = (prompt) => prompt.includes("needsYou");

async function answer({ sessionId, prompt }) {
  const text = prompt.map((block) => block.text ?? "").join("\n");
  const { catchUp, replies } = script();
  const reply = wantsCatchUp(text)
    ? JSON.stringify(catchUp)
    : (replies.findLast(({ to }) => text.includes(to))?.text ?? "Nothing is written for that.");
  await wait(wantsCatchUp(text) ? 200 : 1500);
  const messageId = NodeCrypto.randomUUID();
  for (const chunk of reply.match(/(?:\S+\s*){1,3}/gu) ?? []) {
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: chunk },
        },
      },
    });
    if (!wantsCatchUp(text)) await wait(40);
  }
  return { stopReason: "end_turn" };
}

function handle({ method, params }) {
  const { model } = script();
  const models = {
    currentModelId: model.id,
    availableModels: [{ modelId: model.id, name: model.name }],
  };
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
        authMethods: [],
        agentInfo: { name: "t3-demo-script", version: "1" },
      };
    case "session/new":
      return { sessionId: NodeCrypto.randomUUID(), models };
    case "session/load":
    case "session/resume":
      return { models };
    case "session/prompt":
      return answer(params);
    case "authenticate":
    case "session/close":
    case "session/set_mode":
    case "session/set_model":
      return {};
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

NodeReadline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (line.trim() === "") return;
  const { id, ...message } = JSON.parse(line);
  if (id === undefined || message.method === undefined) return;
  try {
    send({ id, result: await handle(message) });
  } catch (error) {
    send({ id, error: { code: error.code ?? -32603, message: error.message } });
  }
});
