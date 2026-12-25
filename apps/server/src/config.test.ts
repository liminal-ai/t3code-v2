import { assert, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveServerConfig } from "./cli/config.ts";
import * as ServerConfig from "./config.ts";

const webFlags = (baseDir: string) => ({
  mode: Option.some("web" as const),
  port: Option.some(3773),
  host: Option.none<string>(),
  baseDir: Option.some(baseDir),
  cwd: Option.some(baseDir),
  devUrl: Option.none<URL>(),
  noBrowser: Option.none<boolean>(),
  bootstrapFd: Option.none<number>(),
  autoBootstrapProjectFromCwd: Option.none<boolean>(),
  logWebSocketEvents: Option.none<boolean>(),
  tailscaleServeEnabled: Option.none<boolean>(),
  tailscaleServePort: Option.none<number>(),
  lan: Option.none<boolean>(),
});

const resolveWithEnv = (baseDir: string, env: Record<string, string>) =>
  resolveServerConfig(webFlags(baseDir), Option.none(), { prepareDirectories: false }).pipe(
    Effect.provide(
      Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
  );

it.layer(NodeServices.layer)("server artifact paths", (it) => {
  it.effect("keeps artifacts in their own folder of the T3 home, beside worktrees", () =>
    Effect.gen(function* () {
      const paths = yield* ServerConfig.deriveServerPaths("/srv/t3", undefined);
      expect(paths.artifactsDir).toBe("/srv/t3/artifacts");
      expect(paths.artifactsDir.startsWith(paths.attachmentsDir)).toBe(false);
      expect(paths.artifactsDir.startsWith(paths.worktreesDir)).toBe(false);
      const devPaths = yield* ServerConfig.deriveServerPaths(
        "/srv/t3",
        new URL("http://localhost:5173"),
      );
      expect(devPaths.artifactsDir).toBe("/srv/t3/artifacts");
    }),
  );

  it.effect("uses an explicit artifacts folder when one is given", () =>
    Effect.gen(function* () {
      const paths = yield* ServerConfig.deriveServerPaths("/srv/t3", undefined, {
        artifactsDir: "/data/library",
      });
      expect(paths.artifactsDir).toBe("/data/library");
    }),
  );

  it.effect("creates the artifacts folder readable only by its owner", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-config-artifacts-" });
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* ServerConfig.ensureServerDirectories(paths);
      const info = yield* fs.stat(paths.artifactsDir);
      expect(info.type).toBe("Directory");
      expect(info.mode & 0o777).toBe(0o700);
    }),
  );

  it.effect("gives each test config its own artifacts folder", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      expect(config.artifactsDir).toBe(path.join(config.baseDir, "artifacts"));
      expect(
        yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(config.artifactsDir))),
      ).toBe(true);
    }).pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-config-layer-test-" })),
    ),
  );

  it.effect("honors T3_ARTIFACTS_DIR, expanding the home folder", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-config-env-" });
      const absolute = yield* resolveWithEnv(baseDir, {
        T3_ARTIFACTS_DIR: path.join(baseDir, "elsewhere"),
      });
      expect(absolute.artifactsDir).toBe(path.join(baseDir, "elsewhere"));

      const relative = yield* resolveWithEnv(baseDir, { T3_ARTIFACTS_DIR: "  ~/artifact-home  " });
      assert(path.isAbsolute(relative.artifactsDir));
      expect(relative.artifactsDir.endsWith(`${path.sep}artifact-home`)).toBe(true);
      expect(relative.artifactsDir.includes("~")).toBe(false);

      const blank = yield* resolveWithEnv(baseDir, { T3_ARTIFACTS_DIR: "   " });
      expect(blank.artifactsDir).toBe(path.join(baseDir, "artifacts"));
    }),
  );

  it.effect("prefers T3CODE_ARTIFACTS_DIR, falling back to T3_ARTIFACTS_DIR when it is blank", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-config-env-" });
      const canonical = path.join(baseDir, "canonical");
      const legacy = path.join(baseDir, "legacy");

      const primary = yield* resolveWithEnv(baseDir, { T3CODE_ARTIFACTS_DIR: canonical });
      expect(primary.artifactsDir).toBe(canonical);

      const both = yield* resolveWithEnv(baseDir, {
        T3CODE_ARTIFACTS_DIR: canonical,
        T3_ARTIFACTS_DIR: legacy,
      });
      expect(both.artifactsDir).toBe(canonical);

      const blankPrimary = yield* resolveWithEnv(baseDir, {
        T3CODE_ARTIFACTS_DIR: "  ",
        T3_ARTIFACTS_DIR: legacy,
      });
      expect(blankPrimary.artifactsDir).toBe(legacy);

      const neither = yield* resolveWithEnv(baseDir, { T3CODE_ARTIFACTS_DIR: " " });
      expect(neither.artifactsDir).toBe(path.join(baseDir, "artifacts"));
    }),
  );
});
