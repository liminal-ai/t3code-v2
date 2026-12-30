import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { refuseReplacedRepositories } from "./ReplacedRepository.ts";

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-replaced-repository-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

// Git can fail once, as with an unreadable config, and answer when it is asked again.
it.live("a folder Git could not read once is not a folder without a repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-replaced-repository-" });
    const [project, slot] = [path.join(tmp, "project"), path.join(tmp, "slot")];
    for (const cwd of [project, slot]) {
      yield* fileSystem.makeDirectory(cwd);
      yield* git.execute({ operation: "test", cwd, args: ["init", "--quiet"] });
    }
    const asked: Array<string> = [];
    const failsOnce = GitVcsDriver.GitVcsDriver.of({
      ...git,
      execute: (input) => {
        asked.push(input.cwd);
        return asked.filter((cwd) => cwd === slot).length === 1 && input.cwd === slot
          ? git.execute({ ...input, args: ["-c", "core.bare=neither", ...input.args] })
          : git.execute(input);
      },
    });

    const failed = yield* refuseReplacedRepositories([
      {
        cwd: slot,
        projectCheckout: project,
        ref: "refs/t3/none",
        isWorktreeSlot: true,
        isOwnWorktree: true,
      },
    ]).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, failsOnce), Effect.flip);

    assert.equal(failed._tag, "VcsProcessExitError");
    assert.include(failed.message, "bad boolean config value");
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);
