import { describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../orchestration-v2/story/Story.ts";

// Codex ignores `config` when it resumes an unloaded thread for a rollback, so the adapter needs
// the thread's own policy to send its project TMPDIR (ProjectTmpDir.ts, CodexAdapterV2.ts).
describe("Fork: a rollback carries the thread's runtime policy", () => {
  const story = Story.make({ name: "rollback-runtime-policy" });

  it.effect("hands the adapter the policy resolved for the rolled-back thread", () => {
    const t1 = Thread.ref("rollback-runtime-policy");
    return story(
      Story.runningTurn(t1, "turn 1"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "turn 2")),
      Story.turnStarts(t1, "turn 2"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, {
        threadId: t1,
        runtimePolicy: { cwd: /rollback-runtime-policy/ },
      }),
      Story.succeed(Provider.rollbackThread),
      Story.runs(t1, ["completed", "rolled_back"]),
    );
  });
});
