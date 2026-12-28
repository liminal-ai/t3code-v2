// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes Node's createServer.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactActor } from "@t3tools/contracts/fork/artifacts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ArtifactConfigStore from "./ArtifactConfigStore.ts";
import * as ArtifactDelivery from "./ArtifactDelivery.ts";
import * as ArtifactGit from "./ArtifactGit.ts";
import { safeProjectSegment } from "./ArtifactPaths.ts";
import * as ArtifactService from "./ArtifactService.ts";
import * as ArtifactSigner from "./ArtifactSigner.ts";

/** Registers `projectId` in the real project store, as creating the project in T3 would. */
export const registerProject = Effect.fn("Artifacts.registerProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make(`event:artifacts:project:${projectId}`),
    type: "project.created",
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "2026-12-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId,
      title: projectId,
      workspaceRoot: `/projects/${projectId}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  });
});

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

const configLayer = (devUrl: URL | undefined) => {
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "t3-artifact-routes-" });
  return devUrl === undefined
    ? base
    : Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, devUrl })),
      ).pipe(Layer.provide(base));
};

/** The real filesystem, as if it kept no birth times. */
export const layerWithoutBirthtimes = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) => ({
    ...fs,
    lstat: (path: string) =>
      Effect.map(fs.lstat(path), (info) => ({ ...info, birthtime: Option.none<Date>() })),
  })),
).pipe(Layer.provideMerge(NodeServices.layer));

/** The artifact services, delivery grants and real session auth over one in-memory database. */
export const makeArtifactStackLayer = (
  options: {
    readonly devUrl?: URL | undefined;
    readonly platform?: typeof layerWithoutBirthtimes;
  } = {},
) =>
  ArtifactDelivery.layer.pipe(
    Layer.provideMerge(ArtifactService.layer),
    Layer.provideMerge(
      Layer.mergeAll(ArtifactSigner.layer, ArtifactConfigStore.layer, ArtifactGit.layer()),
    ),
    Layer.provideMerge(makeGhMock().layer),
    Layer.provideMerge(
      EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(ServerEnvironment.layerIdentity),
      ),
    ),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(configLayer(options.devUrl)),
    Layer.provideMerge(Layer.mergeAll(options.platform ?? NodeServices.layer, NodeCrypto.layer)),
  );

// Redirects stay visible, so a test sees the direct link's 302 before it follows it.
const layerTestServer = HttpServer.layerTestClient.pipe(
  Layer.provide(
    Layer.fresh(FetchHttpClient.layer).pipe(
      Layer.provide(
        Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false, redirect: "manual" }),
      ),
    ),
  ),
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
);

/** Serves `app` on a loopback port; it stops with the test's scope. */
export const serveForTest = Effect.fn("Artifacts.serveForTest")(function* <E, R>(
  app: Layer.Layer<never, E, R>,
) {
  const built = yield* Layer.build(
    HttpRouter.serve(app, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(layerTestServer),
    ),
  );
  return {
    client: Context.get(built, HttpClient.HttpClient),
    origin: HttpServer.formatAddress(Context.get(built, HttpServer.HttpServer).address),
  };
});

export const SECRET_MARKER = "TOP-SECRET";

export const TRIP_SITE_FILES: Readonly<Record<string, string>> = {
  "index.html": `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Trip Companion</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <h1>Florida stops</h1>
    <ul id="stops"></ul>
    <script type="module" src="./app.js"></script>
  </body>
</html>
`,
  "app.js": `import { formatStop } from "./lib/format.js";
import { STOP_PREFIX } from "./lib/extra.mjs";

const response = await fetch("./data/stops.json");
const stops = await response.json();
const list = document.getElementById("stops");
for (const stop of stops) {
  const item = document.createElement("li");
  item.textContent = STOP_PREFIX + formatStop(stop);
  list.append(item);
}
document.body.dataset.ready = "true";
`,
  "lib/format.js": `export const formatStop = (stop) => stop.name + " (" + stop.day + ")";
`,
  "lib/extra.mjs": `export const STOP_PREFIX = "Stop: ";
`,
  "data/stops.json": `[{"name":"Everglades","day":"Mon"},{"name":"Key West","day":"Tue"}]
`,
  "styles.css": `body { font-family: sans-serif; }
`,
};

export const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255,
]);
const PDF_TEXT = "%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n";
const SVG_TEXT = `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>`;

/**
 * One project holding a site, its sibling secrets, a second site, a standalone HTML file beside
 * a secret, a few non-document files, and a link inside the site that points out of it.
 */
export const seedTripLibrary = Effect.fn("Artifacts.seedTripLibrary")(function* (
  projectId: ProjectId,
) {
  const service = yield* ArtifactService.ArtifactService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = (relativePath: string, content: string, encoding?: "base64") =>
    service.create({
      projectId,
      path: relativePath,
      content,
      ...(encoding === undefined ? {} : { encoding }),
      actor: PATRICK,
    });
  const site = (relativePath: string, files: Readonly<Record<string, string>>) =>
    service.create({
      projectId,
      path: relativePath,
      siteFiles: Object.entries(files).map(([name, content]) => ({ relativePath: name, content })),
      actor: PATRICK,
    });

  const tripSite = yield* site("trips/florida/trip-companion", TRIP_SITE_FILES);
  yield* file("trips/florida/sibling-secret.md", `# ${SECRET_MARKER} sibling notes\n`);
  yield* site("trips/florida/other-site", {
    "index.html": "<!doctype html><title>Other</title>",
    "secret.json": `{"secret":"${SECRET_MARKER} other site"}`,
  });
  const standalone = yield* file(
    "notes/standalone.html",
    "<!doctype html><title>Standalone</title><p id=note>Standalone note</p>",
  );
  yield* file("notes/sibling-secret.md", `${SECRET_MARKER} beside the standalone page\n`);
  yield* file("media/chart.png", Buffer.from(PNG_BYTES).toString("base64"), "base64");
  yield* file("media/report.pdf", PDF_TEXT);
  yield* file("media/diagram.svg", SVG_TEXT);
  yield* file("media/readme.md", "# Readme\n");

  const projectDir = path.join(config.artifactsDir, "projects", safeProjectSegment(projectId)!);
  yield* fs.symlink(
    "../sibling-secret.md",
    path.join(projectDir, "trips", "florida", "trip-companion", "leak.md"),
  );
  return { tripSite, standalone, projectDir };
});
