import { assert, it } from "@effect/vitest";
import { t3CodeOrchestrationSections } from "@t3tools/provider-core/server/orchestrationInstructions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

// LH-412. Everything below is real, Git and the task folders included, except the provider: its
// runs stay `starting`, which is enough for a parent to delegate and a child to get its folder.

const codex = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codex, model: "gpt-5.4" } as const;

const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("no provider runs in these tests"),
};

const provider: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-28T00:00:00.000Z",
  models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const layerServer = OrchestratorMcpService.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-delegated-worktree-",
      name: "delegated-worktree",
      settings: { branchNamingMode: "static" },
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      providerRegistry: ProviderRegistryMock.layer([provider]),
    }),
  ),
);

const decodeInput = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestratorMcpDelegateTaskInput),
);

/** The thread once its workspace is ready, or once preparing it failed. */
const prepared = Effect.fn("test.prepared")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  yield* threads.streamStoredEventsFrom({ threadId }).pipe(
    Stream.filter(
      ({ event }) =>
        (event.type === "run.updated" || event.type === "run.created") &&
        ["starting", "failed", "cancelled"].includes(event.payload.status),
    ),
    Stream.runHead,
  );
  const projection = yield* threads.getThreadProjection(threadId);
  assert.equal(projection.runs[0]?.status, "starting");
  return projection.thread;
});

/** A project with `nested` repositories `repo1`..., in a folder that is a repository or a plain one. */
const makeProject = Effect.fn("test.makeProject")(function* (input: {
  readonly name: string;
  /** `inside-git` is a plain folder somewhere in another repository. */
  readonly root: "git" | "plain" | "inside-git";
  readonly nested: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-delegated-worktree-" }),
  );
  // The machine's temp folder can itself sit in a repository, which a plain folder must not see.
  vi.stubEnv("GIT_CEILING_DIRECTORIES", path.dirname(tmp));
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
  const workspaceRoot = path.join(tmp, input.name);
  const repositories = Array.from({ length: input.nested }, (_, index) =>
    path.join(workspaceRoot, `repo${index + 1}`),
  );
  yield* fs.makeDirectory(workspaceRoot);
  const outer = { git: [workspaceRoot], "inside-git": [tmp], plain: [] }[input.root];
  for (const repository of [...outer, ...repositories]) {
    yield* fs.makeDirectory(repository, { recursive: true });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "delegate@example.test"],
      ["config", "user.name", "Delegate"],
      ["commit", "--allow-empty", "-m", "initial"],
    ])
      yield* git.execute({ operation: "delegated-worktree-test", cwd: repository, args });
  }
  const projectId = ProjectId.make(`project:${input.name}`);
  yield* (yield* ProjectService.ProjectService).create({
    commandId: CommandId.make(`command:project:${input.name}`),
    projectId,
    title: input.name,
    workspaceRoot,
  });
  return { name: input.name, projectId, workspaceRoot, repositories };
});

type Project = Effect.Success<ReturnType<typeof makeProject>>;

/** A thread of the project with a live turn, and the MCP scope its agent calls tools with. */
const makeParent = Effect.fn("test.makeParent")(function* (
  project: Project,
  workspaceStrategy: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"],
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threadId = ThreadId.make(`thread:${project.name}:parent`);
  yield* launches.launch({
    commandId: CommandId.make(`command:launch:${project.name}`),
    threadId,
    projectId: project.projectId,
    title: "Parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy,
    initialMessage: {
      messageId: MessageId.make(`message:${project.name}`),
      text: "Delegate it.",
      attachments: [],
    },
    createdBy: "user",
    creationSource: "web",
  });
  const thread = yield* prepared(threadId);
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("env-local"),
    requestNamespace: `session:${project.name}`,
    thread: {
      threadId,
      providerSessionId: `session:${project.name}`,
      providerInstanceId: codex,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  return { thread, scope };
});

/** Delegates with a new worktree, as an agent's JSON call, and reads what the child got. */
const delegate = Effect.fn("test.delegate")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  options: Record<string, unknown> = {},
) {
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const task = yield* service.delegateTask(
    scope,
    yield* decodeInput({
      task: "Change it.",
      title: "Change it",
      isolation: "worktree",
      ...options,
    }),
  );
  assert(task.childThreadId !== null);
  const child = yield* prepared(task.childThreadId);
  assert(child.worktreePath !== null);
  const folder = yield* taskFolders.find(child.worktreePath);
  const nested = folder?.repositories ?? [];
  // A repository is in the child's folder only as its own checkout, never as an empty folder.
  const onDisk = yield* fs.readDirectory(child.worktreePath);
  assert.sameMembers(
    onDisk.filter((entry) => entry.startsWith("repo")),
    nested.map((repository) => repository.name),
  );
  const { runs } = yield* threads.getThreadProjection(task.childThreadId);
  return {
    worktreePath: child.worktreePath,
    hasRoot: yield* fs.exists(path.join(child.worktreePath, ".git")),
    nested: nested.map((repository) => repository.name).toSorted(),
    strategy: runs[0]?.workspacePreparation,
  };
});

const names = (count: number) => Array.from({ length: count }, (_, index) => `repo${index + 1}`);

it("agents are offered repositories, and told that a nested repository needs it", () => {
  const schema = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_task);
  assert.deepNestedInclude(schema, {
    "properties.repositories": {
      type: "array",
      items: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      maxItems: 128,
      description:
        "'worktree' only. Absolute paths of nested repos to add. Default at a Git root: none.",
    },
  });
  for (const nativeSubagents of [true, false]) {
    const [orchestration] = t3CodeOrchestrationSections(nativeSubagents);
    assert.include(orchestration, "plus `repositories` for nested repos");
  }
});

it.layer(layerServer)("delegate_task worktree repositories", (it) => {
  it.effect.each([
    // The launch's own default selection takes every nested repository up to 8, and none past it.
    { nested: 3 },
    { nested: 9 },
  ])(
    "a child of a Git project's main checkout gets only the root of $nested nested",
    ({ nested }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const project = yield* makeProject({ name: `root-${nested}`, root: "git", nested });
          const { scope } = yield* makeParent(project, { type: "root" });

          const omitted = yield* delegate(scope);
          assert.isTrue(omitted.hasRoot);
          assert.notEqual(omitted.worktreePath, project.workspaceRoot);
          assert.deepEqual(omitted.nested, []);
          assert.deepInclude(omitted.strategy, { startFromOrigin: false, repositories: [] });

          assert.deepEqual((yield* delegate(scope, { repositories: [] })).nested, []);

          const chosen = [project.repositories[0]!, project.repositories.at(-1)!];
          const named = yield* delegate(scope, {
            repositories: chosen.map((path) => ({ path })),
          });
          assert.isTrue(named.hasRoot);
          assert.deepEqual(named.nested, ["repo1", `repo${nested}`]);
          // Named repositories must all get a worktree, so none is marked optional.
          assert.deepInclude(named.strategy, {
            startFromOrigin: false,
            repositories: chosen.map((path) => ({ path })),
          });
          assert.notProperty(named.strategy, "discoveredOptional");
        }),
      ),
  );

  it.effect("repositories it cannot check out are refused before a task starts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* makeProject({ name: "refused", root: "git", nested: 1 });
        const { scope, thread } = yield* makeParent(project, { type: "root" });
        const [repository] = project.repositories;

        for (const isolation of [null, "shared"]) {
          for (const repositories of [[{ path: repository }], []]) {
            const error = yield* Effect.flip(delegate(scope, { isolation, repositories }));
            assert.deepInclude(error, {
              code: "invalid_request",
              message: 'repositories needs isolation "worktree". Pass both, or omit repositories.',
            });
          }
        }
        const remote = yield* Effect.flip(
          delegate(scope, {
            isolation: "shared",
            repositories: [{ path: repository }],
            target: { environmentId: "env-elsewhere" },
          }),
        );
        assert.deepInclude(remote, { code: "invalid_request" });
        assert.include(String(remote), 'needs isolation "worktree"');

        const missing = `${project.workspaceRoot}/missing`;
        for (const [path, detail] of [
          [missing, `"${missing}" is not a tracked folder of project "refused".`],
          ["repo1", '"repo1" is not a tracked folder of project "refused".'],
        ] as const) {
          const error = yield* Effect.flip(delegate(scope, { repositories: [{ path }] }));
          assert.deepInclude(error, {
            code: "invalid_request",
            message: `${detail} Pass \`repositories\` paths from the project's tracked Git folders.`,
          });
        }

        const otherProject = yield* Effect.flip(
          delegate(scope, {
            repositories: [{ path: repository }],
            target: { projectId: "project:other" },
          }),
        );
        assert.deepInclude(otherProject, { code: "invalid_request" });
        assert.include(String(otherProject), "A local task runs in this thread's project.");

        const threads = yield* ThreadManagement.ThreadManagementService;
        const { subagents } = yield* threads.getThreadProjection(thread.id);
        assert.lengthOf(subagents, 0);
      }),
    ),
  );

  it.effect("a child of a worktree parent keeps the launch default unless it names some", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const { nested, inherited } of [
          { nested: 3, inherited: names(3) },
          { nested: 9, inherited: [] },
        ]) {
          const project = yield* makeProject({ name: `worktree-${nested}`, root: "git", nested });
          const { scope, thread } = yield* makeParent(project, {
            type: "worktree",
            baseRef: "main",
            branch: `feature/parent-${nested}`,
            repositories: [{ path: project.repositories[0]! }],
          });
          assert.isNotNull(thread.worktreePath);

          const omitted = yield* delegate(scope);
          assert.deepEqual(omitted.nested, inherited);
          assert.notProperty(omitted.strategy, "repositories");

          assert.deepEqual((yield* delegate(scope, { repositories: [] })).nested, []);
          const named = yield* delegate(scope, {
            repositories: [{ path: project.repositories[1]! }],
          });
          assert.isTrue(named.hasRoot);
          assert.deepEqual(named.nested, ["repo2"]);
          // The parent's branch still names its commit, so nested repositories can match it.
          assert.deepInclude(named.strategy, { baseRef: `feature/parent-${nested}` });
        }
      }),
    ),
  );

  it.effect("a child in a plain project folder gets every repository unless it names some", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const [root, nested] of [
          ["plain", 2],
          ["plain", 9],
          // Git finds a repository here, but not one the child could get a checkout of.
          ["inside-git", 2],
          ["inside-git", 9],
        ] as const) {
          const project = yield* makeProject({ name: `${root}-${nested}`, root, nested });
          const { scope } = yield* makeParent(project, { type: "root" });

          const omitted = yield* delegate(scope);
          assert.isFalse(omitted.hasRoot);
          assert.deepEqual(omitted.nested, names(nested));

          const named = yield* delegate(scope, {
            repositories: [{ path: project.repositories[1]! }],
          });
          assert.deepEqual(named.nested, ["repo2"]);

          // Without a repository of its own, the folder would hold no checkout at all.
          assert.deepInclude(yield* Effect.flip(delegate(scope, { repositories: [] })), {
            code: "invalid_request",
            message:
              "The project folder has no repository of its own, and `repositories` names none that can get a worktree. Pass `repositories` paths from the project's tracked Git folders.",
          });
        }
      }),
    ),
  );

  it.effect("a child of a plain project's task folder gets its parent's repositories", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* makeProject({ name: "plain-worktree", root: "plain", nested: 3 });
        const { scope } = yield* makeParent(project, {
          type: "worktree",
          baseRef: "HEAD",
          repositories: [{ path: project.repositories[0]! }],
        });
        assert.deepEqual((yield* delegate(scope)).nested, ["repo1"]);
        const named = yield* delegate(scope, {
          repositories: [{ path: project.repositories[2]! }],
        });
        assert.deepEqual(named.nested, ["repo3"]);
      }),
    ),
  );
});
