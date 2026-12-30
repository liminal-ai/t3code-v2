/**
 * Where a file rewind takes a folder for one T3 makes worktrees in, and where T3 writes one. A link
 * in the path never makes the first answer weaker than the second.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";

it.effect("a rewind goes by the two names under a managed folder, a write by where they lead", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-worktree-place-" }),
    );
    const at = (...names: ReadonlyArray<string>) => path.join(tmp, ...names);
    const link = (to: string, from: string) => fileSystem.symlink(to, from);
    for (const folder of ["now/shop/real", "before/shop/real", "out/real", "out/holder"])
      yield* fileSystem.makeDirectory(at(folder), { recursive: true });
    yield* link(at("now"), at("now-link"));
    yield* link("/", at("root-link"));
    // Links in a place T3 named: at the worktree, at the project's directory, and at both.
    yield* link(at("out/real"), at("now/shop/linked"));
    yield* link(at("out"), at("now/linked"));
    yield* link(at("out/holder"), at("now/both"));
    yield* link(at("out/real"), at("out/holder/linked"));
    yield* link(at("out"), at("before/linked"));
    // Links from elsewhere to such a place.
    yield* link(at("now/shop"), at("to-project"));
    yield* link(at("now/shop/real"), at("to-worktree"));

    const answers = Effect.fnUntraced(function* (worktreePath: string) {
      const isManaged = yield* makeIsManagedWorktreePath;
      return {
        rewind: yield* isManaged(worktreePath, { followLink: false }),
        write: yield* isManaged(worktreePath),
      };
    });
    const layer = Layer.mergeAll(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({
          ...config,
          worktreesDir: at("default"),
        })),
      ).pipe(Layer.provide(ServerConfig.layerTest(tmp, tmp))),
      ServerSettings.layerTest({
        worktreesDirectory: at("now-link"),
        previousWorktreesDirectories: [at("before"), at("root-link"), "/"],
      }),
    );
    const both = { rewind: true, write: true };
    const rewindOnly = { rewind: true, write: false };
    const neither = { rewind: false, write: false };
    for (const [place, expected] of [
      [at("now-link/shop/real"), both],
      [at("now/shop/real"), both],
      [at("now/shop/missing"), both],
      [at("before/shop/real"), both],
      [at("default/shop/missing"), both],
      [at("to-project/real"), both],
      [at("to-worktree"), both],
      [at("now-link/shop/linked"), rewindOnly],
      [at("now-link/linked/real"), rewindOnly],
      [at("now-link/linked/missing"), rewindOnly],
      [at("now-link/both/linked"), rewindOnly],
      [at("now/linked/real"), rewindOnly],
      [at("before/linked/real"), rewindOnly],
      [at("now-link/shop"), neither],
      [at("now-link/shop/real/src"), neither],
      [at("now-link/linked/real/src"), neither],
      [at("out/real"), neither],
      ["now-link/shop/real", neither],
      [`${tmp}/now-link/shop/../shop/real`, neither],
      ["/", neither],
      ["/etc", neither],
      ["/etc/missing", neither],
    ] as const)
      assert.deepEqual(yield* answers(place).pipe(Effect.provide(layer)), expected, place);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
