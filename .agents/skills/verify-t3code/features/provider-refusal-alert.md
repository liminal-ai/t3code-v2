# A turn a provider's safety check refused

When a provider's own safety check refuses an agent's turn, one fixed thread gets a short message that names the refused thread and run. The user names that thread in the server's environment. The refused thread shows its provider error as before and gets no message.

## Sub-features

- `refusal-notice` puts one message in the receiving thread, with ids only.
- `refusal-streak` sends nothing for a second refusal in a row, and sends again after a turn that ended another way.
- `refusal-other` sends nothing for a failure that matches no row of the signature table, such as a usage limit, a plain provider error or an ACP `refusal` stop.
- `refusal-self` sends nothing when the receiving thread is refused, or when it answers a notice.
- `refusal-archived` sends nothing to an archived receiving thread.
- `refusal-child` names the parent thread when the refused thread is a delegated child.
- `refusal-off` does nothing without the setting.

## How to get to it (user POV)

- Start the server with `T3CODE_PROVIDER_REFUSAL_ALERT_THREAD=<thread id>` in its environment. Take the raw id from the CLI: `t3 thread list` prints one for each thread. The id in the browser's URL is encoded, for example `mcp%3A…` for `mcp:…`, and does not work. The thread must not be archived. An archived thread gets no notice, and the server's start log does not say so.
- Open that thread after a provider refuses a turn in any other thread.

## Driving it with t3v

Preconditions:

- `node $T3V doctor` prints no `FAIL`.
- A disposable project folder, here `<project>`. See [projects.md](./projects.md).
- `<dir>` is a folder under the run's scratch.
- For `refusal-child` only, `Claude` shows `Authenticated` in Settings > Providers.

- **Stand-in agent.** No real provider refuses on request, so save this ACP agent as `<dir>/refusing-agent.mjs`. It ends each turn the way the last `case:<name>` in the prompt asks, and answers `ok` to anything else.

  ```js
  import { randomUUID } from "node:crypto";
  import { createInterface } from "node:readline";

  const errors = {
    refused: "This content was flagged for possible cybersecurity risk.",
    limit: "Usage limit reached.",
    error: "The server had an error.",
  };
  const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const models = {
    currentModelId: "refusals",
    availableModels: [{ modelId: "refusals", name: "Refusals" }],
  };

  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined || method === undefined) return;
    const reply = (result) => send({ id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [],
      });
    if (method === "session/new") return reply({ sessionId: randomUUID(), models });
    if (method === "session/load") return reply({ models });
    if (method !== "session/prompt") return reply({});
    const text = params.prompt.map((block) => block.text ?? "").join("\n");
    const name = [...text.matchAll(/case:([a-z-]+)/g)].at(-1)?.[1];
    if (name in errors) return send({ id, error: { code: -32603, message: errors[name] } });
    if (name === "acp-refusal") return reply({ stopReason: "refusal" });
    const content = { type: "text", text: "ok" };
    const update = { sessionUpdate: "agent_message_chunk", content };
    send({ method: "session/update", params: { sessionId: params.sessionId, update } });
    reply({ stopReason: "end_turn" });
  });
  ```

- **Add it as a provider.** `settings` replaces the whole `providerInstances` value, so run `node $T3V settings` first and keep the instances it prints, such as `devReplay`. Then run `node $T3V settings providerInstances='{<the instances it printed>,"refusalStandIn":{"driver":"acpRegistry","displayName":"Refusal stand-in","config":{"source":"local","commandPath":"<absolute path of node>","commandArgs":["<dir>/refusing-agent.mjs"]}}}'`. Settings > Providers lists `Refusal stand-in`.
- **Wait for its model.** The server lists the stand-in's models a little after it adds the provider. Until then `thread start` fails with `Model refusals is not advertised by provider refusalStandIn`. In Settings > Providers, select `Refusal stand-in` and wait until **Models** lists `Refusals`.
- **Make the threads.** Run `node apps/server/src/bin.ts thread start --base-dir .t3 --provider refusalStandIn --model refusals --title "Receiver" --wait --json <project> "hello"`, and the same with `--title "Source"`. Both reply `ok`. Keep the `threadId` that each command prints. Those are the raw ids that the steps below use.
- **Off.** Before the setting is on, run `node apps/server/src/bin.ts thread send --base-dir .t3 --wait <source id> "case:refused"`. It exits 1. The receiver gets nothing, and the dev log has `provider refusal alert is off`. Then send `hello` to the source, so that its last run completed.
- **Turn it on.** Run `node $T3V down`, then `T3CODE_PROVIDER_REFUSAL_ALERT_THREAD=<receiver id> node $T3V up` and `node $T3V browser open`. The new dev log has `provider refusal alert is on` with the receiver's id. That line proves only that the server could read a thread with that id at start. It does not prove that a notice can arrive, because the server logs it for an archived or deleted thread too. If the log has `provider refusal alert's recipient could not be read` instead, that one read failed, so check that the id is the raw one. The server still watches for refusals and tries the receiver again for each notice, so this line does not prove that no notice will arrive.
- **Refused.** Send `case:refused` to the source. Open the receiver and run `node $T3V browser shot <dir>/notice`. Its timeline has one message that starts `Automated notice from T3 Code. The user did not send this.`, then the source's id, its run, the time, `Provider: refusalStandIn (acpRegistry), model refusals` and `Matched: openai-cyber`. The receiver answers `ok`. The source shows the provider's error and no new message.
- **Streak.** Send `case:refused` to the source again. The receiver still has one notice. Send `hello`, then `case:refused`. The receiver has a second notice, for the newest run.
- **Other failures.** Send `case:limit`, `case:error` and `case:acp-refusal` to the source, one at a time. Each run fails, and the receiver still has two notices. `case:limit` checks only the wording: the server stores it as a plain `provider_error` whose message mentions a usage limit. The real-layer test "sends nothing for a usage limit, a plain provider error or a generic ACP refusal" covers a failure of class `usage_limit`.
- **Receiver refused.** Send `case:refused` to the receiver. No thread gets a notice, and the dev log has `provider refusal alert's own recipient was refused` once for that run.
- **Delegated child.** This step needs `Claude` to show `Authenticated` in Settings > Providers. If it does not, do not drive the step, and list `Delegated child` in the review as not driven, with that reason. If it does, start a thread on Claude Haiku 5.5 and ask it to call `delegate_task` once with mode `async`, task `case:refused`, target providerInstanceId `refusalStandIn` and model `refusals`. The receiver gets a notice whose `Thread:` is the child and whose `Parent thread:` is the Claude thread.
- **Receiver archived.** Choose **Archive thread** in the receiver's menu. Send `hello` and then `case:refused` to the source. The dev log has one `provider refusal alert not delivered` for that run, with the thread ids, the run id, the signature id and `ThreadManagementThreadArchivedError`, and the receiver stays archived with no new message.
- **Proof.** After each step, run `node $T3V outcome sql "select created_at, json_extract(payload_json, '$.text') from orchestration_v2_projection_messages where message_id like 'message:fork-provider-refusal:%' order by created_at"`, which prints every notice sent. `node $T3V outcome sql "select ordinal, status, completed_at from orchestration_v2_projection_runs where thread_id = '<source id>' order by ordinal"` shows the runs they name. Search the dev log for the refusal sentence: no `provider refusal` line holds it.
- **Clean up.** Run `node $T3V down`. Delete the worktree's `.t3`, `<project>` and `<dir>`, which hold the threads, the provider entry and the agent.

## Gotchas

- The server reads the setting once, at start. Changing the receiving thread needs `down` and `up`.
- `thread send --wait` exits 1 for a failed run, which is the expected end of every `case:` turn.
- Each refused run gets at most one attempt and one alert line in the dev log per server process, although a project with Git writes the run again when its checkpoint lands. A notice that could not be delivered is not tried again. After a restart, a write within 10 minutes of the run's end can try again, and the receiver still gets one message.
- A refusal from before the setting was on sends nothing at start. It sends its notice only if the server writes that run again within 10 minutes of its end, such as when a delegated child of the refused thread finishes.
- The stand-in runs on the `acpRegistry` driver, so it can drive only the `openai-cyber` row. The three `claude-` rows need the `claudeAgent` driver, and `providerRefusalSignatures.test.ts` and `ProviderRefusalAlert.test.ts` cover them. Never ask Claude for a real refusal.
- The refusal sentence is in the stand-in agent, so a provider can refuse the verifier's own turn for reading it. Do not retry that turn. Hand the drive to another provider's model.
- The delegated child needs a real parent, because the stand-in and `Replay (dev)` never call T3's MCP tools.
