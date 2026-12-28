import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as BoatStandIn from "../../../testkit/BoatStandIn.ts";
import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as BoatCli from "./BoatCli.ts";

const threadId = ThreadId.make("thread:cli");

/** `lim-boat` from a repository's own checkout, as it is before a thread has a worktree. */
const withMainCheckout = <A, E, R>(
  use: (input: {
    readonly boat: BoatStandIn.BoatStandIn;
    readonly cli: BoatCli.BoatCli["Service"];
    readonly repo: string;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "boat-cli-" }),
    );
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "boat@example.test"],
      ["config", "user.name", "Boat"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "boat-cli-test", cwd: repo, args });
    }
    const boat = yield* BoatStandIn.make;
    const cli = yield* BoatCli.BoatCli.pipe(
      Effect.provide(
        BoatCli.layer.pipe(
          Layer.provide(ProcessRunner.layer),
          Layer.provide(boat.layerEnvironment),
        ),
      ),
    );
    return yield* use({ boat, cli, repo });
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "boat-cli-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

const NOT_APPROVED = "this repo is not approved to go to Boat; Lee decides on others";

it.live("a main checkout can pick a template but never becomes a box", () =>
  withMainCheckout(({ boat, cli, repo }) =>
    Effect.gen(function* () {
      const listed = yield* cli.preflight(repo);
      assert.isNull(listed.refused);
      assert.deepEqual(
        listed.templates.map(({ id, label, size, prepared }) => [id, label, size, prepared]),
        [
          ["node", "Node", "4 vCPU, 8 GB", true],
          ["browser", "Browser", "8 vCPU, 16 GB", null],
        ],
      );
      yield* boat.control({ bareList: true });
      assert.deepEqual(yield* cli.preflight(repo), listed);
      assert.isTrue(yield* cli.installed);

      const refused = yield* cli.start({ threadId, worktreePath: repo }, {}).pipe(Effect.flip);
      assert.equal(refused.reason, "not-allowed");
      assert.include(refused.message, "main checkout");
      assert.deepEqual(yield* boat.boxes, {});
    }),
  ),
);

it.live("a repo Boat does not take is refused with lim-boat's reason", () =>
  withMainCheckout(({ boat, cli, repo }) =>
    Effect.gen(function* () {
      yield* boat.control({ approved: false });
      assert.deepEqual(yield* cli.preflight(repo), { refused: NOT_APPROVED, templates: [] });
      yield* boat.control({ approved: false, templates: "unsupported" });
      assert.deepEqual(yield* cli.preflight(repo), { refused: NOT_APPROVED, templates: [] });
    }),
  ),
);

it.live("a lim-boat from before templates still offers Boat, without a choice of template", () =>
  withMainCheckout(({ boat, cli, repo }) =>
    Effect.gen(function* () {
      yield* boat.control({ templates: "unsupported" });
      assert.deepEqual(yield* cli.preflight(repo), { refused: null, templates: [] });
      assert.deepEqual(
        (yield* boat.calls).map((call) => call.command),
        ["templates", "status"],
      );
    }),
  ),
);

it.live("a machine without lim-boat is not set up for Boat", () =>
  withMainCheckout(({ repo }) =>
    Effect.gen(function* () {
      const cli = yield* BoatCli.BoatCli;
      assert.isFalse(yield* cli.installed);
      const missing = yield* cli.preflight(repo).pipe(Effect.flip);
      assert.equal(missing.reason, "not-installed");
      assert.include(missing.message, "not set up for Boat");
    }).pipe(
      Effect.provide(
        BoatCli.layer.pipe(
          Layer.provide(ProcessRunner.layer),
          Layer.provide(
            Layer.succeed(HostProcess.Environment, {
              T3CODE_LIM_BOAT_BIN: "/nonexistent/lim-boat",
            }),
          ),
        ),
      ),
    ),
  ),
);

it.live.each([
  ["the account is full", "lim-boat: the account is full (exit 125)"],
  ["gave up with exit code 125.", "lim-boat: gave up with exit code 125."],
  ["the setup failed with exit code 1", "lim-boat: the setup failed with exit code 1 (exit 125)"],
  ["it still runs:\n  lim-boat kill 1", "lim-boat: it still runs:\n  lim-boat kill 1\n(exit 125)"],
] as const)("a refusal that says '%s' names its exit code once", ([stderr, message]) =>
  withMainCheckout(({ boat, cli, repo }) =>
    Effect.gen(function* () {
      yield* boat.control({ fail: { status: { exit: 125, stderr } } });
      const refused = yield* cli.status({ threadId, worktreePath: repo }).pipe(Effect.flip);
      assert.equal(refused.message, message);
      assert.equal(refused.exitCode, 125);
    }),
  ),
);

it("keeps the reason lim-boat ends on, without the progress before it", () => {
  assert.equal(
    BoatCli.boatFailureReason(
      "bx_1 is a new box\nsent the branch\nlim-boat: both sides changed a.ts. Nothing here was changed.\nNext: git diff ref\n",
    ),
    "lim-boat: both sides changed a.ts. Nothing here was changed.\nNext: git diff ref",
  );
  assert.equal(BoatCli.boatFailureReason("usage: lim-boat\n"), "usage: lim-boat");
});
