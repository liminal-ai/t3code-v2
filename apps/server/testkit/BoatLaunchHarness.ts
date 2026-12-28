/** A real repository and launch service over a stand-in `lim-boat`, for tests of Boat threads. */
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatLaunch } from "@t3tools/contracts/fork/boat";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as BoatStandIn from "./BoatStandIn.ts";
import * as McpToolkitSupport from "./McpToolkitSupport.ts";
import * as ServerConfig from "../src/config.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import { layerTaskFoldersWithGit } from "../src/workspace/TaskFolders.testkit.ts";

export const projectId = ProjectId.make("project:boat");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("no provider runs in launch tests"),
};

export interface BoatLaunchFixture {
  readonly boat: BoatStandIn.BoatStandIn;
  readonly repo: string;
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
  /** Worktrees whose local setup script ran. */
  readonly localSetups: Array<string>;
}

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "boat-launch-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real repository, a real launch service and a controllable `lim-boat`. */
export const withBoat = <A, E, R>(
  use: (fixture: BoatLaunchFixture) => Effect.Effect<A, E, R>,
  options: { readonly trackedFolder?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "boat-launch-" }),
    );
    const makeRepository = Effect.fnUntraced(function* (name: string) {
      const repository = path.join(tmp, name);
      yield* fileSystem.makeDirectory(repository);
      for (const args of [
        ["init", "-b", "main"],
        ["config", "user.email", "boat@example.test"],
        ["config", "user.name", "Boat"],
        ["commit", "--allow-empty", "-m", "initial"],
      ]) {
        yield* git.execute({ operation: "boat-launch-test", cwd: repository, args });
      }
      return repository;
    });
    const repo = yield* makeRepository("repo");
    const trackedFolders =
      options.trackedFolder === true ? [{ name: "api", path: yield* makeRepository("api") }] : [];
    const boat = yield* BoatStandIn.make;
    const localSetups: Array<string> = [];
    const project = {
      id: projectId,
      title: "Project",
      workspaceRoot: repo,
      repositoryIdentity: null,
      faviconPath: null,
      defaultModelSelection: modelSelection,
      defaultThreadEnvMode: null,
      scripts: [],
      trackedFolders,
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
      deletedAt: null,
    } as const;
    const database = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-boat-launch-",
      name: "boat-launch",
      baseDir: repo,
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
      databaseLayer: database,
    });
    const overrides = Layer.mergeAll(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (service) =>
          ProjectService.ProjectService.of({
            ...service,
            getById: (id) =>
              Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
            getByWorkspaceRoot: () => Effect.succeedSome(project),
          }),
        ),
      ),
      Layer.succeed(
        ProjectSetupScriptRunner.ProjectSetupScriptRunner,
        ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
          runForThread: (input) =>
            Effect.sync(() => {
              localSetups.push(input.worktreePath);
              return { status: "no-script" as const };
            }),
        }),
      ),
      Layer.effect(
        TextGeneration.TextGeneration,
        Effect.map(TextGeneration.TextGeneration, (service) =>
          TextGeneration.TextGeneration.of({
            ...service,
            generateBranchName: () => Effect.succeed({ branch: "generated-branch" }),
          }),
        ),
      ),
      layerTaskFoldersWithGit({ workspaceRoot: repo, trackedFolders, thread: null }).pipe(
        Layer.orDie,
      ),
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
          ManagedProjectFolders.ManagedProjectFolders.of({
            ...service,
            isScratchProject: () => Effect.succeed(false),
            folderForThread: () => Effect.succeedNone,
          }),
        ),
      ),
    ).pipe(
      Layer.provideMerge(base),
      Layer.provideMerge(
        boat.layer.pipe(
          Layer.provideMerge(database),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    const layer = Layer.merge(
      Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides)),
      EffectOutbox.layer.pipe(Layer.provide(overrides)),
    );
    return yield* use({ boat, repo, git, localSetups }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerGit), Effect.scoped);

/** The project as stored, for what reads it there and not through the project service. */
export const storeProject = Effect.fnUntraced(function* (workspaceRoot: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const now = "2026-12-28T00:00:00.000Z";
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("event:boat:project"),
    type: "project.created",
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId,
      title: "Project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [],
      createdAt: now,
      updatedAt: now,
    },
  });
});

/** Accepts a launch on its own branch, which goes on in the background. */
export const startLaunch = Effect.fnUntraced(function* (
  name: string,
  on?: BoatLaunch | { readonly worktreePath: string },
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const launched = yield* launches.launch({
    commandId: CommandId.make(`command:${name}`),
    threadId: ThreadId.make(`thread:${name}`),
    projectId,
    title: "Boat thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy:
      on !== undefined && "worktreePath" in on
        ? { type: "existing_worktree", worktreePath: on.worktreePath }
        : {
            type: "worktree",
            baseRef: "main",
            branch: `feature/${name}`,
            ...(on === undefined ? {} : { boat: on }),
          },
    initialMessage: {
      messageId: MessageId.make(`message:${name}`),
      text: "Fix the build",
      attachments: [],
    },
    createdBy: "user",
    creationSource: "web",
  });
  return launched.threadId;
});

export const launch = (name: string, on?: BoatLaunch | { readonly worktreePath: string }) =>
  Effect.flatMap(startLaunch(name, on), settled);

/** The thread once its launch has let its first run start, or has failed it. */
export const settled = Effect.fnUntraced(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const done = (status: string | undefined) =>
    status === "starting" || status === "failed" || status === "cancelled";
  const afterSequence = yield* threads.getThreadEventSequence(threadId);
  const now = yield* threads.getThreadProjection(threadId);
  if (done(now.runs.at(-1)?.status)) return now;
  yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
    Stream.filter(
      (stored) => stored.event.type === "run.updated" && done(stored.event.payload.status),
    ),
    Stream.take(1),
    Stream.runDrain,
  );
  return yield* threads.getThreadProjection(threadId);
});

export const send = Effect.fnUntraced(function* (threadId: ThreadId, name: string) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${name}`),
    threadId,
    messageId: MessageId.make(`message:${name}`),
    text: "Go on",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  });
});

export const failureText = (projection: Effect.Success<ReturnType<typeof settled>>) =>
  projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : []))[0];

export const commandsOf = (calls: ReadonlyArray<BoatStandIn.BoatCall>) =>
  calls.map((call) => [call.command, ...call.args].join(" "));

export const startsOf = (calls: ReadonlyArray<BoatStandIn.BoatCall>) =>
  commandsOf(calls).filter((command) => command.startsWith("start"));
