import { assert, describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ArtifactEvent } from "@t3tools/contracts/fork/artifacts";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { makeRun, runEvent, threadCreatedEvent } from "../../../../testkit/PersistenceFixtures.ts";
import { createAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../../mcp/McpToolExposure.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ArtifactConfigStore from "../ArtifactConfigStore.ts";
import * as ArtifactGit from "../ArtifactGit.ts";
import * as ArtifactService from "../ArtifactService.ts";
import { registerProject } from "../Artifacts.testkit.ts";
import {
  ArtifactListTool,
  ArtifactManageTool,
  ArtifactReadTool,
  ArtifactShowTool,
  ArtifactWriteTool,
} from "./tools.ts";

const environmentId = EnvironmentId.make("artifact-mcp-environment");
const LINKED = EnvironmentId.make("artifact-mcp-linked");
const FAMILY = ProjectId.make("family");
const WORKSHOP = ProjectId.make("workshop");
const THREAD_A = ThreadId.make("thread-family-a");
const THREAD_B = ThreadId.make("thread-family-b");
const THREAD_C = ThreadId.make("thread-workshop-c");
const MCP_UUID = "6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b";
const MCP_PROJECT = ProjectId.make(`mcp:${MCP_UUID}`);
const UUID_PROJECT = ProjectId.make("0b5e7a3c-1d2f-4a6b-9c8d-7e6f5a4b3c2d");
const THREAD_M = ThreadId.make("thread-mcp-m");
const THREAD_U = ThreadId.make("thread-uuid-u");
const ARTIFACT_TOOLS = [
  "artifact_list",
  "artifact_read",
  "artifact_write",
  "artifact_manage",
  "artifact_show",
];

const shell = (
  id: ThreadId,
  projectId: ProjectId,
  title: string,
  runtimeMode: RuntimeMode,
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id, {
    runtimeMode,
    activeRunId: RunId.make(`run:${id}`),
  }),
  projectId,
  title,
});

const SHELLS = [
  shell(THREAD_A, FAMILY, "Trip planner", "full-access"),
  shell(THREAD_B, FAMILY, "Budget helper", "approval-required"),
  shell(THREAD_C, WORKSHOP, "Shop notes", "auto-accept-edits"),
  shell(THREAD_M, MCP_PROJECT, "MCP project", "full-access"),
  shell(THREAD_U, UUID_PROJECT, "UUID project", "full-access"),
];

const layerSeedThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = SHELLS.flatMap((thread, index) => {
      const created = threadCreatedEvent(
        `seed:artifact-mcp:thread:${index}`,
        McpToolAccessTestkit.idleThreadProjection(thread).thread,
      );
      const run = makeRun(thread.id, thread.activeRunId as RunId, thread.createdAt, {
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        userMessageId: MessageId.make(`msg:artifact-mcp:${index}`),
        status: "running",
        startedAt: null,
      });
      return [created, runEvent(`seed:artifact-mcp:run:${index}`, "run.created", run)];
    });
    yield* eventSink.write({ events });
    yield* registerProject(FAMILY);
    yield* registerProject(WORKSHOP);
    yield* registerProject(MCP_PROJECT);
    yield* registerProject(UUID_PROJECT);
  }),
);

const layerArtifacts = ArtifactService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ArtifactConfigStore.layer,
      ArtifactGit.layer().pipe(Layer.provideMerge(ArtifactGit.commandRunnerLayer)),
    ),
  ),
);

const layerSupport = Layer.mergeAll(layerSeedThreads, layerArtifacts).pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-artifact-mcp-",
      name: "artifact-mcp",
      environmentDescriptor: {
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      },
    }),
  ),
);

const layerServer = Layer.mergeAll(
  McpHttpServer.layerArtifactToolkit,
  McpHttpServer.layerToolSearch,
).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer));

const layerTest = layerServer.pipe(Layer.provideMerge(layerSupport));

interface Forwarded {
  readonly tool: string;
  readonly environmentId: EnvironmentId;
  readonly params: unknown;
}
const forwarded: Array<Forwarded> = [];
const FORWARDED_RESULTS: Readonly<Record<string, unknown>> = {
  artifact_list: { items: [], nextCursor: null, totalCount: 0 },
  artifact_read: {
    key: "art_remote",
    path: "remote.md",
    title: "Remote",
    kind: "markdown",
    viewerPath: "/artifacts/remote/remote.md",
    directPath: "/api/artifacts/direct/remote/remote.md",
    markdownLink: "[Remote](t3-artifact://art_remote)",
    description: null,
    revision: "abc",
    content: "remote\n",
    encoding: "utf8",
    truncated: false,
  },
  artifact_write: {
    key: "art_remote",
    path: "remote.md",
    title: "Remote",
    kind: "markdown",
    viewerPath: "/artifacts/remote/remote.md",
    directPath: "/api/artifacts/direct/remote/remote.md",
    markdownLink: "[Remote](t3-artifact://art_remote)",
    revision: "def",
  },
  artifact_manage: { action: "delete", deletedPath: "remote.md", key: null },
};

/** The real forwarding service, answering for the linked environment instead of calling it. */
const layerRecordedForwarding = Layer.effect(
  PeerForwarding.PeerForwarding,
  Effect.map(PeerForwarding.PeerForwarding, (real) =>
    PeerForwarding.PeerForwarding.of({
      ...real,
      call: <T extends Tool.Any>(
        _scope: McpInvocationContext.McpInvocationScope,
        tool: T,
        target: EnvironmentId,
        params: Tool.Parameters<T>,
      ) => {
        forwarded.push({ tool: tool.name, environmentId: target, params });
        return Effect.succeed(FORWARDED_RESULTS[tool.name] as Tool.Success<T>);
      },
    }),
  ),
);

const layerForwardingTest = layerServer.pipe(
  Layer.provide(layerRecordedForwarding),
  Layer.provideMerge(layerSupport),
);

const threadScope = (
  threadId: ThreadId,
  toolExposure?: "deferred" | "deferred-proxy",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  ...(toolExposure === undefined ? {} : { toolExposure }),
});

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${access}`,
  thread: undefined,
  client: { sessionId: `client-${access}`, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const A = threadScope(THREAD_A);
const B = threadScope(THREAD_B);
const C = threadScope(THREAD_C);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "artifact-mcp", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "artifact-mcp", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const callTool = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      ),
  );

const succeeded = <T extends Tool.Any>(tool: T) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(tool.successSchema)) as (
    input: unknown,
  ) => Effect.Effect<Tool.Success<T>, Schema.SchemaError>;
  return (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
    Effect.gen(function* () {
      const result = yield* callTool(scope, tool.name, args);
      const text = result.content[0];
      assert(result.isError !== true, text?.type === "text" ? text.text : "tool failed");
      return yield* decode(result.structuredContent).pipe(Effect.orDie);
    });
};

const failed = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const result = yield* callTool(scope, name, args);
    expect(result.isError).toBe(true);
    const text = result.content[0];
    assert(text?.type === "text");
    return JSON.parse(text.text) as {
      readonly _tag: string;
      readonly code: string;
      readonly message: string;
      readonly currentRevision?: string;
    };
  });

const list = succeeded(ArtifactListTool);
const read = succeeded(ArtifactReadTool);
const write = succeeded(ArtifactWriteTool);
const manage = succeeded(ArtifactManageTool);
const show = succeeded(ArtifactShowTool);

/** Every event the library publishes from here on. */
const recordEvents = Effect.gen(function* () {
  const service = yield* ArtifactService.ArtifactService;
  const events: Array<ArtifactEvent> = [];
  yield* service.subscribe().pipe(
    Stream.runForEach((event) => Effect.sync(() => events.push(event))),
    Effect.forkChild({ startImmediately: true }),
  );
  return events;
});

const presents = (events: ReadonlyArray<ArtifactEvent>) =>
  events.filter((event) => event.type === "present");

const projectDir = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return path.join(config.artifactsDir, "projects", projectId.replaceAll(":", "%3A"));
  });

const TRIP_SITE = [
  { relativePath: "index.html", content: "<!doctype html><title>Trip Companion</title>" },
  { relativePath: "app.js", content: "console.log('stops');\n" },
  { relativePath: "data/stops.json", content: '[{"name":"Key West"}]\n' },
];

describe("artifact MCP toolkit", () => {
  it.effect("is found through tool_search and tool_call, and no client loads it up front", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const registered = server.tools.filter(({ tool }) => ARTIFACT_TOOLS.includes(tool.name));
      expect(registered.map(({ tool }) => [tool.name, tool._meta])).toEqual(
        ARTIFACT_TOOLS.map((name) => [name, undefined]),
      );
      const exposure = McpToolExposure.make(
        () => [],
        () => Effect.void,
      );
      expect(exposure.isListed("session", "delegate_task", "deferred")).toBe(true);
      for (const name of ARTIFACT_TOOLS) {
        expect(exposure.isListed("session", name, "deferred")).toBe(false);
        expect(exposure.isListed("session", name, "deferred-proxy")).toBe(false);
      }

      const proxied = threadScope(THREAD_A, "deferred-proxy");
      for (const query of ["artifact", "artifacts"]) {
        const result = yield* callTool(proxied, "tool_search", { query });
        const found = (result.structuredContent as McpToolExposure.ToolSearchResult).tools;
        expect(found.map((tool) => tool.name).toSorted(), query).toEqual(ARTIFACT_TOOLS.toSorted());
        expect(found.every((tool) => tool.inputSchema !== undefined)).toBe(true);
      }
      const deliverables = yield* callTool(proxied, "tool_search", { query: "deliverables" });
      expect(
        (deliverables.structuredContent as McpToolExposure.ToolSearchResult).tools
          .map((tool) => tool.name)
          .toSorted(),
      ).toEqual(["artifact_show", "artifact_write"]);
      const showSearch = yield* callTool(proxied, "tool_search", { query: "show artifact" });
      expect(
        (showSearch.structuredContent as McpToolExposure.ToolSearchResult).tools[0]?.name,
      ).toBe("artifact_show");

      const viaProxy = yield* callTool(proxied, "tool_call", {
        name: "artifact_write",
        arguments: { action: "create", path: "notes/hello.md", content: "# Hello\n" },
      });
      expect(viaProxy.isError).not.toBe(true);
      const direct = yield* read(A, { key: "notes/hello.md" });
      expect(direct).toMatchObject({ title: "Hello", content: "# Hello\n", kind: "markdown" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists the whole library across pages and filters it", () =>
    Effect.gen(function* () {
      yield* write(A, {
        action: "create",
        path: "notes/packing.md",
        content: "# Packing\n",
        description: "Beach gear for the Keys",
      });
      yield* write(A, { action: "create", path: "notes/budget.csv", content: "item,cost\n" });
      yield* write(A, {
        action: "create",
        path: "trips/florida/itinerary.md",
        content: "# Itinerary\n",
      });
      yield* write(A, {
        action: "create",
        path: "media/chart.png",
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
        encoding: "base64",
      });
      yield* write(A, { action: "create", path: "trips/florida/companion", siteFiles: TRIP_SITE });

      const all = yield* list(A, {});
      expect(all.totalCount).toBe(5);
      expect(all.nextCursor).toBeNull();
      expect(all.items.map((item) => item.path)).toEqual([
        "media/chart.png",
        "notes/budget.csv",
        "notes/packing.md",
        "trips/florida/companion",
        "trips/florida/itinerary.md",
      ]);
      expect(all.items.find((item) => item.kind === "site")).toMatchObject({
        path: "trips/florida/companion",
        fileCount: 3,
        title: "Trip Companion",
      });

      const pages: Array<ReadonlyArray<string>> = [];
      let cursor: string | null | undefined;
      do {
        const page = yield* list(A, { limit: 2, ...(cursor ? { cursor } : {}) });
        expect(page.totalCount).toBe(5);
        pages.push(page.items.map((item) => item.key));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
      expect(pages.flat()).toEqual(all.items.map((item) => item.key));

      const paths = (items: ReadonlyArray<{ readonly path: string }>) =>
        items.map((item) => item.path);
      expect(paths((yield* list(A, { query: "beach" })).items)).toEqual(["notes/packing.md"]);
      expect(paths((yield* list(A, { query: "FLORIDA" })).items)).toEqual([
        "trips/florida/companion",
        "trips/florida/itinerary.md",
      ]);
      expect(paths((yield* list(A, { query: "Budget" })).items)).toEqual(["notes/budget.csv"]);
      expect(paths((yield* list(A, { folder: "trips/florida" })).items)).toEqual([
        "trips/florida/companion",
        "trips/florida/itinerary.md",
      ]);
      expect(paths((yield* list(A, { kind: "markdown" })).items)).toEqual([
        "notes/packing.md",
        "trips/florida/itinerary.md",
      ]);

      for (const item of all.items) {
        expect((yield* read(A, { key: item.key })).path).toBe(item.path);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads content, single site files, older revisions and history", () =>
    Effect.gen(function* () {
      const created = yield* write(A, {
        action: "create",
        path: "notes/plan.md",
        content: "v1\n",
      });
      yield* write(A, { action: "update", key: created.key, content: "v2\n" });
      yield* manage(A, { action: "move", key: created.key, toPath: "archive/plan.md" });

      const current = yield* read(A, { key: created.key });
      expect(current).toMatchObject({
        path: "archive/plan.md",
        content: "v2\n",
        encoding: "utf8",
        truncated: false,
        createdByThreadId: THREAD_A,
        markdownLink: `[Plan](t3-artifact://${created.key})`,
      });
      expect(yield* read(A, { key: created.key, revision: created.revision })).toMatchObject({
        path: "archive/plan.md",
        revision: created.revision,
        content: "v1\n",
      });
      const withHistory = yield* read(A, { key: created.key, includeHistory: true });
      expect(withHistory.history?.map((entry) => entry.message)).toEqual([
        "Move notes/plan.md to archive/plan.md",
        "Update notes/plan.md",
        "Create notes/plan.md",
      ]);
      expect(
        (yield* read(A, { key: created.key, includeHistory: true, historyLimit: 1 })).history,
      ).toHaveLength(1);
      expect((yield* read(A, { key: "archive/plan.md", maxBytes: 1 })).content).toBe("v");

      const site = yield* write(A, {
        action: "create",
        path: "trips/companion",
        siteFiles: TRIP_SITE,
      });
      yield* write(A, {
        action: "update",
        key: site.key,
        siteFiles: TRIP_SITE.map((file) =>
          file.relativePath === "app.js" ? { ...file, content: "console.log('new');\n" } : file,
        ),
      });
      const appNow = yield* read(A, { key: site.key, siteFile: "app.js" });
      expect(appNow).toMatchObject({
        kind: "site",
        siteFile: "app.js",
        content: "console.log('new');\n",
      });
      expect(appNow.siteFiles?.map((file) => file.relativePath).toSorted()).toEqual([
        "app.js",
        "data/stops.json",
        "index.html",
      ]);
      expect(
        (yield* read(A, { key: site.key, siteFile: "app.js", revision: site.revision })).content,
      ).toBe("console.log('stops');\n");
      expect((yield* read(A, { key: site.key, siteFile: "data/stops.json" })).content).toBe(
        '[{"name":"Key West"}]\n',
      );

      yield* write(A, { action: "create", path: "trips/secret.md", content: "TOP-SECRET\n" });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.symlink(
        "../secret.md",
        path.join(yield* projectDir(FAMILY), "trips", "companion", "leak.md"),
      );
      for (const siteFile of [
        "../secret.md",
        "../../trips/secret.md",
        "/etc/passwd",
        ".git/config",
        ".t3-artifacts/meta.json",
        "leak.md",
        "missing.js",
      ]) {
        const refusal = yield* failed(A, "artifact_read", { key: site.key, siteFile });
        expect(refusal._tag, siteFile).toBe("ArtifactError");
        expect(["invalid_path", "not_found"], siteFile).toContain(refusal.code);
        expect(JSON.stringify(refusal)).not.toContain("TOP-SECRET");
      }
      expect(
        (yield* failed(A, "artifact_read", { key: created.key, siteFile: "index.html" })).code,
      ).toBe("invalid_input");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads a moved site's file as it was before the move, and never a symlink", () =>
    Effect.gen(function* () {
      const site = yield* write(A, {
        action: "create",
        path: "trips/companion",
        siteFiles: TRIP_SITE,
      });
      yield* write(A, {
        action: "update",
        key: site.key,
        siteFiles: TRIP_SITE.map((file) =>
          file.relativePath === "app.js" ? { ...file, content: "console.log('new');\n" } : file,
        ),
      });
      yield* manage(A, { action: "move", key: site.key, toPath: "archive/companion" });
      const before = yield* read(A, { key: site.key, siteFile: "app.js", revision: site.revision });
      expect(before).toMatchObject({
        path: "archive/companion",
        revision: site.revision,
        siteFile: "app.js",
        content: "console.log('stops');\n",
      });
      expect(before.siteFiles?.map((file) => file.relativePath).toSorted()).toEqual([
        "app.js",
        "data/stops.json",
        "index.html",
      ]);

      yield* write(A, { action: "create", path: "notes/secret.md", content: "TOP-SECRET\n" });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* projectDir(FAMILY);
      yield* fs.symlink("../../notes/secret.md", path.join(dir, "archive", "companion", "leak.md"));
      const runner = yield* ArtifactGit.ArtifactCommandRunner;
      const git = (args: ReadonlyArray<string>) =>
        runner
          .run({ command: "git", args, cwd: dir })
          .pipe(Effect.map((result) => new TextDecoder().decode(result.stdout).trim()));
      yield* git(["add", "--", "archive/companion/leak.md"]);
      yield* git([
        "-c",
        "user.name=Hand",
        "-c",
        "user.email=hand@t3.local",
        "commit",
        "-q",
        "-m",
        "by hand",
      ]);
      const linkRev = yield* git(["rev-parse", "HEAD"]);
      expect(yield* git(["ls-tree", linkRev, "--", "archive/companion/leak.md"])).toMatch(
        /^120000 /,
      );

      for (const [siteFile, revision, code] of [
        ["leak.md", linkRev, "invalid_path"],
        ["leak.md", undefined, "not_found"],
        ["../../notes/secret.md", linkRev, "invalid_path"],
        [".git/config", linkRev, "invalid_path"],
        [".t3-artifacts/meta.json", site.revision, "invalid_path"],
      ] as const) {
        const refusal = yield* failed(A, "artifact_read", {
          key: site.key,
          siteFile,
          ...(revision === undefined ? {} : { revision }),
        });
        expect({ siteFile, revision, code: refusal.code }).toEqual({ siteFile, revision, code });
        expect(JSON.stringify(refusal)).not.toContain("TOP-SECRET");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("saves, updates and promotes without showing anything to the user", () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      const draft = yield* write(A, {
        action: "create",
        path: "notes/draft.md",
        title: "Plan [v1] \\ final",
        description: "First pass",
        content: "# Draft\n",
      });
      expect(draft.markdownLink).toBe(`[Plan \\[v1\\] \\\\ final](t3-artifact://${draft.key})`);
      expect(yield* read(A, { key: draft.key })).toMatchObject({
        title: "Plan [v1] \\ final",
        description: "First pass",
      });

      const site = yield* write(A, { action: "create", path: "sites/trip", siteFiles: TRIP_SITE });
      expect(site).toMatchObject({ kind: "site", fileCount: 3, title: "Trip Companion" });

      const updated = yield* write(A, {
        action: "update",
        key: draft.key,
        content: "# Draft\n\nMore\n",
        description: "Second pass",
        expectedRevision: draft.revision,
      });
      expect(updated.revision).not.toBe(draft.revision);
      const conflict = yield* failed(A, "artifact_write", {
        action: "update",
        key: draft.key,
        content: "# Stale\n",
        expectedRevision: draft.revision,
      });
      expect(conflict).toEqual({
        _tag: "ArtifactError",
        code: "revision_conflict",
        message: `notes/draft.md changed since revision ${draft.revision}.`,
        currentRevision: updated.revision,
      });
      yield* write(A, { action: "update", key: draft.key, title: null, description: null });
      expect(yield* read(A, { key: draft.key })).toMatchObject({
        title: "Draft",
        description: null,
        content: "# Draft\n\nMore\n",
      });

      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachment = (threadId: ThreadId, extension: string, content: string) =>
        Effect.gen(function* () {
          const attachmentId = createAttachmentId(threadId, extension);
          assert(attachmentId !== null);
          yield* fs.writeFileString(
            path.join(config.attachmentsDir, `${attachmentId}.${extension}`),
            content,
          );
          return attachmentId;
        });
      const photo = yield* write(A, {
        action: "promote",
        attachmentId: yield* attachment(THREAD_A, "png", "png-bytes"),
        path: "media/beach.png",
        title: "Beach",
      });
      expect(photo).toMatchObject({ path: "media/beach.png", kind: "image", title: "Beach" });
      const page = yield* write(A, {
        action: "promote",
        attachmentId: yield* attachment(THREAD_A, "html", "<title>Route</title><p>Route</p>"),
        description: "Rendered route",
      });
      expect(page).toMatchObject({ kind: "html", title: "Route" });
      expect((yield* read(A, { key: page.key })).createdByThreadId).toBe(THREAD_A);

      const foreign = yield* attachment(THREAD_B, "png", "other");
      expect(
        (yield* failed(A, "artifact_write", { action: "promote", attachmentId: foreign })).code,
      ).toBe("attachment_invalid");
      expect(
        (yield* failed(clientScope("full-access"), "artifact_write", {
          action: "promote",
          projectId: FAMILY,
          attachmentId: foreign,
        })).code,
      ).toBe("thread_credential_required");

      expect(events.filter((event) => event.type === "changed").length).toBeGreaterThan(0);
      expect(presents(events)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("moves, restores and deletes as new commits without showing anything", () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      const note = yield* write(A, { action: "create", path: "notes/a.md", content: "v1\n" });
      yield* write(A, { action: "update", key: note.key, content: "v2\n" });
      yield* write(A, { action: "create", path: "notes/b.md", content: "b\n" });
      const site = yield* write(A, { action: "create", path: "sites/trip", siteFiles: TRIP_SITE });

      expect(yield* manage(A, { action: "move", key: note.key, toPath: "archive/a.md" })).toEqual({
        action: "move",
        fromPath: "notes/a.md",
        toPath: "archive/a.md",
        moved: [{ key: note.key, fromPath: "notes/a.md", toPath: "archive/a.md" }],
      });
      const movedSite = yield* manage(A, { action: "move", key: site.key, toPath: "sites/keys" });
      expect(movedSite).toMatchObject({ toPath: "sites/keys" });
      const folder = yield* manage(A, { action: "move", key: "notes", toPath: "old-notes" });
      expect(folder).toMatchObject({ fromPath: "notes", toPath: "old-notes" });
      expect((yield* read(A, { key: "old-notes/b.md" })).content).toBe("b\n");
      expect((yield* read(A, { key: site.key, siteFile: "app.js" })).path).toBe("sites/keys");

      const afterMove = yield* read(A, { key: note.key, includeHistory: true });
      expect(afterMove.content).toBe("v2\n");
      const restoredPreMove = yield* manage(A, {
        action: "restore",
        key: note.key,
        revision: note.revision,
      });
      assert(restoredPreMove.action === "restore");
      expect(restoredPreMove).toMatchObject({
        action: "restore",
        key: note.key,
        path: "archive/a.md",
        markdownLink: `[A](t3-artifact://${note.key})`,
      });
      const afterRestore = yield* read(A, { key: note.key, includeHistory: true });
      expect(afterRestore.content).toBe("v1\n");
      expect(afterRestore.history).toHaveLength((afterMove.history?.length ?? 0) + 1);
      expect(afterRestore.history?.[0]?.sha).toBe(restoredPreMove.revision);
      yield* manage(A, { action: "restore", key: note.key, revision: afterMove.revision });
      expect((yield* read(A, { key: note.key })).content).toBe("v2\n");
      expect((yield* read(A, { key: note.key, revision: restoredPreMove.revision })).content).toBe(
        "v1\n",
      );

      expect(yield* manage(A, { action: "delete", key: note.key })).toEqual({
        action: "delete",
        deletedPath: "archive/a.md",
        key: note.key,
      });
      expect((yield* failed(A, "artifact_read", { key: note.key })).code).toBe("not_found");
      expect((yield* failed(A, "artifact_manage", { action: "move", key: site.key })).code).toBe(
        "invalid_request",
      );
      expect(
        new Set(events.flatMap((event) => (event.type === "changed" ? [event.reason] : []))),
      ).toEqual(new Set(["created", "updated", "moved", "restored", "deleted"]));
      expect(presents(events)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("archives out of ordinary listings, reads archived ones, and unarchives", () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      const note = yield* write(A, { action: "create", path: "travel/drive.md", content: "v1\n" });
      yield* write(A, { action: "update", key: note.key, content: "v2\n" });
      yield* write(A, { action: "create", path: "travel/keep.md", content: "keep\n" });

      const archived = yield* manage(A, { action: "archive", key: note.key });
      assert(archived.action === "archive");
      expect(archived).toMatchObject({ key: note.key, path: "travel/drive.md" });
      expect(archived.archivedAt).toBeDefined();

      const keys = (page: { readonly items: ReadonlyArray<{ readonly key: string }> }) =>
        page.items.map((item) => item.key);
      const active = yield* list(A, {});
      expect(active.items.map((item) => item.path)).toEqual(["travel/keep.md"]);
      const onlyArchived = yield* list(A, { status: "archived" });
      expect(keys(onlyArchived)).toEqual([note.key]);
      expect(onlyArchived.items[0]?.archivedAt).toBe(archived.archivedAt);
      expect((yield* list(A, { status: "all" })).totalCount).toBe(2);

      const reading = yield* read(A, { key: note.key, includeHistory: true });
      expect([reading.content, reading.archivedAt]).toEqual(["v2\n", archived.archivedAt]);
      expect(reading.history?.map((entry) => entry.message)).toEqual([
        "Archive travel/drive.md",
        "Update travel/drive.md",
        "Create travel/drive.md",
      ]);
      expect((yield* read(A, { key: note.key, revision: note.revision })).content).toBe("v1\n");
      expect(
        (yield* failed(A, "artifact_write", { action: "update", key: note.key, content: "x" }))
          .code,
      ).toBe("invalid_input");

      yield* write(A, { action: "create", path: "travel/drive.md", content: "new\n" });
      expect(
        (yield* failed(A, "artifact_manage", { action: "unarchive", key: note.key })).code,
      ).toBe("already_exists");
      const restored = yield* manage(A, {
        action: "unarchive",
        key: note.key,
        toPath: "travel/drive-restored.md",
      });
      assert(restored.action === "unarchive");
      expect([restored.key, restored.path, restored.archivedAt]).toEqual([
        note.key,
        "travel/drive-restored.md",
        undefined,
      ]);
      expect((yield* list(A, { status: "archived" })).items).toEqual([]);
      expect((yield* failed(A, "artifact_manage", { action: "archive", key: "travel" })).code).toBe(
        "invalid_input",
      );
      expect(
        events.flatMap((event) =>
          event.type === "changed" && (event.reason === "archived" || event.reason === "unarchived")
            ? [event.reason]
            : [],
        ),
      ).toEqual(["archived", "unarchived"]);
      expect(presents(events)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows existing and new artifacts only in the calling thread", () =>
    Effect.gen(function* () {
      const events = yield* recordEvents;
      const existing = yield* write(A, {
        action: "create",
        path: "notes/route.md",
        content: "# Route\n",
      });
      const shown = yield* show(A, { key: existing.key });
      expect(shown).toEqual({
        key: existing.key,
        path: "notes/route.md",
        title: "Route",
        kind: "markdown",
        viewerPath: existing.viewerPath,
        directPath: existing.directPath,
        markdownLink: `[Route](t3-artifact://${existing.key})`,
        presented: true,
        note: "Shown to the user in this thread. Include markdownLink in your reply.",
      });
      const fresh = yield* write(A, { action: "create", path: "sites/new", siteFiles: TRIP_SITE });
      yield* show(A, { key: "sites/new" });
      yield* show(B, { key: existing.key });

      expect(
        presents(events).map((event) => [event.threadId, event.artifactKey, event.presentedBy]),
      ).toEqual([
        [THREAD_A, existing.key, { kind: "agent", label: "Trip planner", threadId: THREAD_A }],
        [THREAD_A, fresh.key, { kind: "agent", label: "Trip planner", threadId: THREAD_A }],
        [THREAD_B, existing.key, { kind: "agent", label: "Budget helper", threadId: THREAD_B }],
      ]);

      const server = yield* McpServer.McpServer;
      const registration = server.tools.find(({ tool }) => tool.name === "artifact_show");
      assert(registration !== undefined);
      expect(Context.getOrUndefined(registration.annotations, McpSchema.EnabledWhen)).toBe(
        McpInvocationContext.hiddenFromOutsideClients,
      );
      expect(
        yield* callTool(clientScope("full-access"), "artifact_show", { key: existing.key }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ _tag: "InvalidParams", message: "Tool 'artifact_show' not found" });
      expect(presents(events)).toHaveLength(3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shares one library across a project's threads and keeps projects apart", () =>
    Effect.gen(function* () {
      const created = yield* write(A, {
        action: "create",
        path: "notes/shared.md",
        content: "# Shared\n",
      });
      expect((yield* list(B, {})).items.map((item) => item.key)).toEqual([created.key]);
      expect((yield* read(B, { key: created.key })).content).toBe("# Shared\n");
      const updated = yield* write(B, {
        action: "update",
        key: created.key,
        content: "# Shared\n\nFrom B\n",
        expectedRevision: created.revision,
      });
      expect((yield* show(B, { key: updated.key })).presented).toBe(true);
      expect(yield* read(A, { key: created.key, projectId: FAMILY })).toMatchObject({
        content: "# Shared\n\nFrom B\n",
        createdByThreadId: THREAD_A,
      });

      for (const [name, args] of [
        ["artifact_list", { projectId: FAMILY }],
        ["artifact_read", { projectId: FAMILY, key: created.key }],
        ["artifact_write", { action: "create", projectId: FAMILY, path: "x.md", content: "x" }],
        ["artifact_manage", { action: "delete", projectId: FAMILY, key: created.key }],
      ] as const) {
        expect((yield* failed(C, name, args)).code, name).toBe("capability_denied");
      }
      expect((yield* failed(C, "artifact_read", { key: created.key })).code).toBe("not_found");
      expect((yield* failed(C, "artifact_show", { key: created.key })).code).toBe("not_found");
      expect((yield* list(C, {})).totalCount).toBe(0);
      yield* write(C, { action: "create", path: "notes/shared.md", content: "# Workshop\n" });
      expect((yield* read(A, { key: "notes/shared.md" })).content).toBe("# Shared\n\nFrom B\n");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lets read-only clients read, and requires a project outside a thread", () =>
    Effect.gen(function* () {
      const created = yield* write(clientScope("full-access"), {
        action: "create",
        projectId: FAMILY,
        path: "notes/outside.md",
        content: "# Outside\n",
      });
      expect(created.path).toBe("notes/outside.md");
      expect(
        (yield* read(A, { key: created.key, includeHistory: true })).history?.[0],
      ).toMatchObject({ authorName: "MCP client" });

      const reader = clientScope("read-only");
      expect((yield* list(reader, { projectId: FAMILY })).totalCount).toBe(1);
      expect((yield* read(reader, { projectId: FAMILY, key: created.key })).content).toBe(
        "# Outside\n",
      );
      expect(
        (yield* failed(reader, "artifact_write", {
          action: "update",
          projectId: FAMILY,
          key: created.key,
          content: "no",
        })).code,
      ).toBe("capability_denied");
      expect(
        (yield* failed(reader, "artifact_manage", {
          action: "delete",
          projectId: FAMILY,
          key: created.key,
        })).code,
      ).toBe("capability_denied");
      expect((yield* failed(reader, "artifact_list", {})).code).toBe("target_required");
      expect((yield* read(A, { key: created.key })).content).toBe("# Outside\n");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a project T3 does not know, and creates no library for it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ghost = ProjectId.make("ghost-project");
      const client = clientScope("full-access");
      const refused = yield* failed(client, "artifact_write", {
        action: "create",
        projectId: ghost,
        path: "notes/orphan.md",
        content: "# Orphan\n",
      });
      expect(refused).toMatchObject({
        code: "not_found",
        message: "No project has id ghost-project.",
      });
      expect((yield* failed(client, "artifact_list", { projectId: ghost })).code).toBe("not_found");
      expect(yield* fs.exists(yield* projectDir(ghost))).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("runs each call that names a linked environment there", () =>
    Effect.gen(function* () {
      forwarded.length = 0;
      const remote = { environmentId: LINKED, projectId: "remote-project" };
      expect(yield* list(A, remote)).toEqual(FORWARDED_RESULTS.artifact_list);
      expect((yield* read(A, { ...remote, key: "remote.md" })).content).toBe("remote\n");
      expect(
        (yield* write(A, { ...remote, action: "create", path: "remote.md", content: "x" })).key,
      ).toBe("art_remote");
      expect(yield* manage(A, { ...remote, action: "delete", key: "remote.md" })).toEqual(
        FORWARDED_RESULTS.artifact_manage,
      );
      expect(forwarded).toEqual([
        { tool: "artifact_list", environmentId: LINKED, params: remote },
        { tool: "artifact_read", environmentId: LINKED, params: { ...remote, key: "remote.md" } },
        {
          tool: "artifact_write",
          environmentId: LINKED,
          params: { ...remote, action: "create", path: "remote.md", content: "x" },
        },
        {
          tool: "artifact_manage",
          environmentId: LINKED,
          params: { ...remote, action: "delete", key: "remote.md" },
        },
      ]);
      const promote = yield* failed(A, "artifact_write", {
        ...remote,
        action: "promote",
        attachmentId: "x",
      });
      expect(promote).toMatchObject({ code: "invalid_request" });
      expect(
        (yield* failed(clientScope("read-only"), "artifact_write", {
          ...remote,
          action: "create",
          path: "remote.md",
          content: "x",
        })).code,
      ).toBe("capability_denied");
      expect(forwarded).toHaveLength(4);
      expect((yield* list(A, { environmentId: environmentId })).totalCount).toBe(0);
    }).pipe(Effect.provide(layerForwardingTest)),
  );

  it.effect("works end to end in a project whose id is mcp:<uuid>, apart from a uuid project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const M = threadScope(THREAD_M);
      const U = threadScope(THREAD_U);
      const segment = `mcp%3A${MCP_UUID}`;

      expect(yield* list(M, {})).toMatchObject({ items: [], totalCount: 0 });
      const note = yield* write(M, {
        action: "create",
        path: "notes/plan.md",
        content: "# Plan\n",
      });
      expect(note.viewerPath).toBe(`/artifacts/${segment}/notes/plan.md?id=${note.key}`);
      expect(note.directPath).toBe(`/api/artifacts/direct/${segment}/notes/plan.md?id=${note.key}`);
      const site = yield* write(M, { action: "create", path: "sites/trip", siteFiles: TRIP_SITE });
      expect((yield* list(M, {})).items.map((item) => item.path)).toEqual([
        "notes/plan.md",
        "sites/trip",
      ]);
      expect((yield* read(M, { key: note.key })).content).toBe("# Plan\n");
      expect((yield* read(M, { key: site.key, siteFile: "data/stops.json" })).content).toBe(
        '[{"name":"Key West"}]\n',
      );
      yield* write(M, { action: "update", key: note.key, content: "# Plan\nv2\n" });
      expect(
        yield* manage(M, { action: "move", key: note.key, toPath: "archive/plan.md" }),
      ).toMatchObject({ fromPath: "notes/plan.md", toPath: "archive/plan.md" });
      yield* manage(M, { action: "restore", key: note.key, revision: note.revision });
      expect((yield* read(M, { key: note.key })).content).toBe("# Plan\n");
      const shown = yield* show(M, { key: site.key });
      expect([shown.presented, shown.viewerPath, shown.directPath]).toEqual([
        true,
        `/artifacts/${segment}/sites/trip?id=${site.key}`,
        `/api/artifacts/direct/${segment}/sites/trip?id=${site.key}`,
      ]);
      expect(yield* manage(M, { action: "delete", key: site.key })).toMatchObject({
        action: "delete",
        deletedPath: "sites/trip",
      });

      const dir = yield* projectDir(MCP_PROJECT);
      expect(dir.endsWith(`/projects/${segment}`)).toBe(true);
      expect(yield* fs.exists(`${dir}/archive/plan.md`)).toBe(true);

      expect((yield* list(U, {})).totalCount).toBe(0);
      expect((yield* failed(U, "artifact_read", { key: note.key })).code).toBe("not_found");
      expect((yield* failed(U, "artifact_list", { projectId: MCP_PROJECT })).code).toBe(
        "capability_denied",
      );
      yield* write(U, { action: "create", path: "archive/plan.md", content: "# UUID\n" });
      expect(yield* fs.readFileString(`${yield* projectDir(UUID_PROJECT)}/archive/plan.md`)).toBe(
        "# UUID\n",
      );
      expect((yield* read(M, { key: "archive/plan.md" })).content).toBe("# Plan\n");
    }).pipe(Effect.provide(layerTest)),
  );
});
