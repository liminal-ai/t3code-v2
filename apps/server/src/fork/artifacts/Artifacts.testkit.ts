import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ArtifactActor } from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../../processRunner.ts";
import * as ArtifactGit from "./ArtifactGit.ts";

export const PATRICK: ArtifactActor = { kind: "agent", label: "Patrick" };
export const LEE: ArtifactActor = { kind: "user", label: "Lee" };

const liveRunnerLayer = ArtifactGit.commandRunnerLayer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeServices.layer),
);

export interface GhMock {
  readonly calls: Array<ReadonlyArray<string>>;
  failure: string | undefined;
}

/** Real git for everything; `gh repo create` becomes a local bare repository, so nothing reaches GitHub. */
export const makeGhMock = () => {
  const mock: GhMock = { calls: [], failure: undefined };
  const layer = Layer.effect(
    ArtifactGit.ArtifactCommandRunner,
    Effect.gen(function* () {
      const live = yield* ArtifactGit.ArtifactCommandRunner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bareRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-gh-" });
      return ArtifactGit.ArtifactCommandRunner.of({
        run: (input) =>
          input.command !== "gh"
            ? live.run(input)
            : Effect.gen(function* () {
                mock.calls.push(input.args);
                if (mock.failure !== undefined) {
                  return { exitCode: 1, stdout: new Uint8Array(), stderr: mock.failure };
                }
                const bare = path.join(bareRoot, `${input.args[2]}.git`);
                yield* fs.makeDirectory(path.dirname(bare), { recursive: true });
                yield* live.run({
                  command: "git",
                  args: ["init", "-q", "--bare", bare],
                  cwd: bareRoot,
                });
                yield* live.run({
                  command: "git",
                  args: ["remote", "add", "origin", bare],
                  cwd: input.cwd,
                });
                yield* live.run({
                  command: "git",
                  args: ["push", "-q", "origin", "HEAD:refs/heads/main"],
                  cwd: input.cwd,
                });
                return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
              }).pipe(Effect.orDie),
      });
    }),
  ).pipe(Layer.provide(Layer.merge(liveRunnerLayer, NodeServices.layer)));
  return { mock, layer };
};
