/**
 * Writes a catch-up for each agent the user has been away from: what the thread set out to do,
 * what changed since the user's last message, and which questions still wait for an answer. It
 * only reads projections. Catch-ups live in memory and in one JSON file per thread, which any
 * server may delete.
 */
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IsoDateTime, MessageId as MessageIdSchema } from "@t3tools/contracts/baseSchemas";
import {
  AgentCatchUp,
  AgentCatchUpError,
  type AgentCatchUpEvent,
} from "@t3tools/contracts/fork/agentCatchUp";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { TextGenerationError } from "@t3tools/contracts/git";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CATCH_UP_REFUSALS, catchUpModelSelection } from "./agentCatchUpModel.ts";
import {
  buildAgentCatchUpPrompt,
  type CatchUpThread,
  isCatchUpAgent,
  isHumanMessage,
  readCatchUpThread,
  toCatchUpBrief,
} from "./agentCatchUpPrompt.ts";

const DEFAULT_IDLE_MINUTES = 25;
const SWEEP_INTERVAL = "1 minute";
const CONCURRENT_GENERATIONS = 2;
const RESPONSE_TIMEOUT = "90 seconds";

export class AgentCatchUpService extends Context.Service<
  AgentCatchUpService,
  {
    readonly list: Effect.Effect<ReadonlyArray<AgentCatchUp>>;
    readonly get: (threadId: ThreadId) => Effect.Effect<AgentCatchUp | null>;
    /** Writes a new catch-up now, whatever the clock says, and answers with its state at once. */
    readonly refresh: (threadId: ThreadId) => Effect.Effect<AgentCatchUp, AgentCatchUpError>;
    /** Every catch-up held, then each change. */
    readonly subscribe: Stream.Stream<AgentCatchUpEvent>;
    /** Follows domain events, and sweeps every minute. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /**
     * Prepares a catch-up for every agent that is due one, and drops the ones no agent owns. The
     * first sweep also loads what an earlier server kept.
     */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/fork/AgentCatchUpService") {}

/** What is kept for a thread between catch-ups, on disk too. */
const Entry = Schema.Struct({
  version: Schema.Literal(1),
  threadId: AgentCatchUp.fields.threadId,
  catchUp: Schema.NullOr(AgentCatchUp),
  /** Nothing older than this gets another catch-up by itself. */
  coveredAt: Schema.NullOr(IsoDateTime),
  /** When the last attempt began, which spaces out the ones that follow. */
  attemptedAt: Schema.NullOr(IsoDateTime),
  /** What the last catch-up cited for its open decisions. The next one reads them again. */
  carriedMessageIds: Schema.Array(MessageIdSchema),
});
type Entry = typeof Entry.Type;
const EntryJson = Schema.fromJsonString(Entry);
const decodeEntry = Schema.decodeUnknownOption(EntryJson);
const encodeEntry = Schema.encodeSync(EntryJson);

const isTextGenerationError = Schema.is(TextGenerationError);
const isAgentCatchUpError = Schema.is(AgentCatchUpError);
const iso = DateTime.formatIso;
const ms = DateTime.toEpochMillis;

/** All a failure may say. A provider's error can quote its output, paths or keys. */
const FAILURE_TEXT = {
  ...CATCH_UP_REFUSALS,
  "timed-out": "Writing the catch-up timed out.",
  "invalid-output": "The model returned a catch-up T3 Code could not read.",
  unknown: "The catch-up could not be written.",
} as const;
type FailureReason = keyof typeof FAILURE_TEXT;

const FAILURE_TEXTS: ReadonlySet<string> = new Set(Object.values(FAILURE_TEXT));

/**
 * Details that T3 Code's own runners word, each matched whole. Only the unlisted model's name
 * varies. A detail that is not here counts as unknown, whatever it quotes.
 */
const TIMEOUT_DETAILS: ReadonlySet<string> = new Set([
  `Timed out after ${RESPONSE_TIMEOUT}.`,
  "Antigravity text generation timed out.",
  "Claude CLI request timed out.",
  "Codex CLI request timed out.",
  "Cursor SDK request timed out.",
  "GitHub Copilot request timed out.",
  "Muse request timed out.",
  "OpenCode did not finish generating in time.",
  "Pi request timed out.",
  "The ACP agent did not answer in time.",
]);
const UNREADABLE_DETAILS: ReadonlySet<string> = new Set([
  ...[
    "ACP agent",
    "Antigravity",
    "Claude",
    "Codex",
    "Cursor SDK",
    "GitHub Copilot",
    "Muse",
    "OpenCode",
    "Pi",
  ].map((provider) => `${provider} returned invalid structured output.`),
  "Antigravity returned empty text generation output.",
  "Claude CLI returned unexpected output format.",
  "GitHub Copilot returned empty output.",
  "OpenCode returned empty output.",
  "Pi returned empty output.",
  "The ACP agent returned no text.",
]);
const UNLISTED_DETAIL =
  /^(?:Codex|The ACP agent) does not list .+ now, and T3 Code sends the conversation to no other model\.$/;

const failureReason = (cause: Cause.Cause<unknown>): FailureReason => {
  const error = Cause.squash(cause);
  if (!isTextGenerationError(error)) return "unknown";
  const { detail } = error;
  if (TIMEOUT_DETAILS.has(detail)) return "timed-out";
  if (UNREADABLE_DETAILS.has(detail)) return "invalid-output";
  if (UNLISTED_DETAIL.test(detail)) return "model-not-listed";
  return (
    Struct.keys(CATCH_UP_REFUSALS).find((reason) => CATCH_UP_REFUSALS[reason] === detail) ??
    "unknown"
  );
};
const failureText = (cause: Cause.Cause<unknown>): string => FAILURE_TEXT[failureReason(cause)];

/** The entry, without the line of a provider's error that an earlier build could store in it. */
const withFixedError = (entry: Entry): Entry =>
  entry.catchUp === null || entry.catchUp.error === null || FAILURE_TEXTS.has(entry.catchUp.error)
    ? entry
    : { ...entry, catchUp: { ...entry.catchUp, error: FAILURE_TEXT.unknown } };

/** Never logs the cause, which can quote a provider or the conversation. */
const logFailure = (
  message: string,
  cause: Cause.Cause<unknown>,
  facts: { readonly threadId?: ThreadId; readonly reason?: FailureReason } = {},
) => Effect.logWarning(message, { ...facts, errorTag: causeErrorTag(cause) });

/** Decisions the brief left open, by the messages that asked them. */
const openDecisionIds = (catchUp: AgentCatchUp | null): ReadonlyArray<MessageId> => [
  ...new Set((catchUp?.brief?.decisions ?? []).flatMap(({ sourceMessageIds }) => sourceMessageIds)),
];

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // "off" stops the automatic ones. A refresh still works.
  const idleMinutes = yield* Config.String("T3_AGENT_CATCHUP_IDLE_MINUTES").pipe(
    Config.option,
    Effect.map(
      Option.match({
        onNone: () => DEFAULT_IDLE_MINUTES,
        onSome: (value) => {
          if (value.trim().toLowerCase() === "off") return null;
          const minutes = Number(value);
          return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_IDLE_MINUTES;
        },
      }),
    ),
    Effect.orElseSucceed(() => DEFAULT_IDLE_MINUTES),
  );
  const idleMs = idleMinutes === null ? null : idleMinutes * 60_000;

  const entries = new Map<ThreadId, Entry>();
  const events = yield* PubSub.unbounded<AgentCatchUpEvent>();
  const generations = yield* FiberMap.make<ThreadId>();
  const permits = yield* Semaphore.make(CONCURRENT_GENERATIONS);
  // Threads a sweep need not read again until they change or their time comes.
  const parked = new Map<ThreadId, { readonly updatedAt: string; readonly until: number | null }>();

  const directory = path.join(stateDir, "fork", "agent-catchup");
  const fileOf = (threadId: ThreadId) =>
    path.join(directory, `${encodeURIComponent(threadId)}.json`);
  const persist = (threadId: ThreadId, entry: Entry | null) =>
    Effect.suspend(() =>
      entry === null
        ? fileSystem.remove(fileOf(threadId), { force: true })
        : writeFileStringAtomically({ filePath: fileOf(threadId), contents: encodeEntry(entry) }),
    ).pipe(
      Effect.provide(platform),
      Effect.catchCause((cause) =>
        logFailure("agent catch-up file not updated", cause, { threadId }),
      ),
    );

  /** `generating` is not worth a file: a server that starts later has nothing under way. */
  const setEntry = Effect.fnUntraced(function* (threadId: ThreadId, entry: Entry | null) {
    const catchUp = entry?.catchUp ?? null;
    if (catchUp?.status !== "generating") yield* persist(threadId, entry);
    const before = entries.get(threadId)?.catchUp ?? null;
    if (entry === null) entries.delete(threadId);
    else entries.set(threadId, entry);
    if (catchUp !== null) yield* PubSub.publish(events, { type: "updated", catchUp });
    else if (before !== null) yield* PubSub.publish(events, { type: "removed", threadId });
  });

  /** Drops the catch-up. What was open in it is read again, unless the thread is gone. */
  const clear = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options: { readonly coveredAt: string | null; readonly forget?: true },
  ) {
    parked.delete(threadId);
    const entry = entries.get(threadId);
    const carriedMessageIds =
      entry === undefined || entry.catchUp === null
        ? (entry?.carriedMessageIds ?? [])
        : [...new Set([...entry.carriedMessageIds, ...openDecisionIds(entry.catchUp)])];
    yield* setEntry(
      threadId,
      options.forget === true || (carriedMessageIds.length === 0 && options.coveredAt === null)
        ? null
        : {
            version: 1,
            threadId,
            catchUp: null,
            coveredAt: options.coveredAt,
            attemptedAt: null,
            carriedMessageIds,
          },
    );
  });

  /** `clear`, once no generation is left to write over it. */
  const discard = (threadId: ThreadId, options: Parameters<typeof clear>[1]) =>
    FiberMap.remove(generations, threadId).pipe(Effect.andThen(clear(threadId, options)));

  const readThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const records = yield* projections.getThreadRecords(
      threadId,
      ["messages", "runs", "runtimeRequests"],
      { messageRoles: ["user", "assistant"], runtimeRequestStatuses: ["pending"] },
    );
    return {
      app: records.thread,
      runtimeRequests: records.runtimeRequests,
      thread: readCatchUpThread({ createdAt: records.thread.createdAt, ...records }),
    };
  });

  /** Whether what was read still stands: the same last message, and none of it taken back. */
  const stillStands = Effect.fnUntraced(function* (threadId: ThreadId, before: CatchUpThread) {
    const { app, thread } = yield* readThread(threadId);
    const present = new Set(thread.messages.map(({ id }) => id));
    return (
      isCatchUpAgent(app) &&
      thread.lastHuman?.id === before.lastHuman?.id &&
      before.messages.every(({ id }) => present.has(id))
    );
  });

  const generate = Effect.fnUntraced(function* (
    threadId: ThreadId,
    pending: AgentCatchUp,
    attemptedAt: string,
  ) {
    const read = yield* readThread(threadId);
    const shell = yield* projections.getThreadShell(threadId);
    if (shell === null) return yield* clear(threadId, { coveredAt: null, forget: true });
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: [
        "user_input_request",
        "approval_request",
        "secret_request",
        "link_request",
        "compaction",
      ],
    });
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      read.app.projectId,
    ).settings;
    const newest = read.thread.messages.at(-1);
    const coverage = {
      lastHumanMessageId: read.thread.lastHuman?.id ?? null,
      lastHumanAt: iso(read.thread.lastHumanAt),
    };
    const coveredAt = read.thread.activityAt === null ? null : iso(read.thread.activityAt);
    const carriedMessageIds = [
      ...new Set([
        ...(entries.get(threadId)?.carriedMessageIds ?? []),
        ...openDecisionIds(pending),
      ]),
    ];

    const outcome = yield* Effect.gen(function* () {
      const instance = yield* instances.getInstance(read.app.providerInstanceId);
      const models = instance === undefined ? [] : (yield* instance.snapshot.getSnapshot).models;
      const modelSelection = catchUpModelSelection(settings, read.app, models, read.thread.runs);
      if (modelSelection === null) {
        return yield* new TextGenerationError({
          operation: "generateAgentCatchUp",
          detail: CATCH_UP_REFUSALS["provider-off"],
        });
      }
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-catchup-" });
      return yield* textGeneration.generateAgentCatchUp({
        cwd,
        prompt: buildAgentCatchUpPrompt({
          now: yield* DateTime.now,
          shell,
          thread: read.thread,
          runtimeRequests: read.runtimeRequests,
          requestItems: turnItems,
          carriedMessageIds,
        }),
        modelSelection,
        projectId: read.app.projectId,
        responseTimeout: RESPONSE_TIMEOUT,
      });
    }).pipe(Effect.scoped, Effect.exit);

    // The user or a rewind can get here first. The event for it discards the entry; this covers a
    // change that lands between the last read and now.
    if (!(yield* stillStands(threadId, read.thread))) {
      return yield* clear(threadId, { coveredAt: null });
    }
    if (outcome._tag === "Failure") {
      yield* logFailure("agent catch-up not written", outcome.cause, {
        threadId,
        reason: failureReason(outcome.cause),
      });
      return yield* setEntry(threadId, {
        version: 1,
        threadId,
        catchUp: {
          ...pending,
          ...coverage,
          status: "unavailable",
          error: failureText(outcome.cause),
        },
        coveredAt,
        attemptedAt,
        carriedMessageIds,
      });
    }
    const { brief, sources } = toCatchUpBrief(outcome.value.output, read.thread.messages);
    yield* setEntry(threadId, {
      version: 1,
      threadId,
      catchUp: {
        ...coverage,
        threadId,
        status: "ready",
        brief,
        sources,
        generatedAt: iso(yield* DateTime.now),
        throughMessageId: newest?.id ?? null,
        throughAt: newest === undefined ? null : iso(newest.createdAt),
        throughRunOrdinal: read.thread.runs.reduce<number | null>(
          (highest, run) => Math.max(highest ?? 0, run.ordinal),
          null,
        ),
        model: outcome.value.modelSelection.model,
        error: null,
      },
      coveredAt,
      attemptedAt,
      // The brief weighed them. What is still open is among its decisions.
      carriedMessageIds: [],
    });
  });

  /** Starts a generation unless one is under way, and answers with the state it leaves. */
  const begin = Effect.fnUntraced(function* (threadId: ThreadId, thread: CatchUpThread) {
    const current = entries.get(threadId);
    if (current?.catchUp?.status === "generating") return current.catchUp;
    const attemptedAt = iso(yield* DateTime.now);
    const lastHumanMessageId = thread.lastHuman?.id ?? null;
    const previous =
      current?.catchUp?.lastHumanMessageId === lastHumanMessageId ? current.catchUp : null;
    const pending: AgentCatchUp = {
      threadId,
      brief: previous?.brief ?? null,
      sources: previous?.sources ?? [],
      generatedAt: previous?.generatedAt ?? null,
      throughMessageId: previous?.throughMessageId ?? null,
      throughAt: previous?.throughAt ?? null,
      throughRunOrdinal: previous?.throughRunOrdinal ?? null,
      model: previous?.model ?? null,
      lastHumanMessageId,
      lastHumanAt: iso(thread.lastHumanAt),
      status: "generating",
      error: null,
    };
    yield* setEntry(threadId, {
      version: 1,
      threadId,
      catchUp: pending,
      coveredAt: current?.coveredAt ?? null,
      attemptedAt,
      carriedMessageIds: current?.carriedMessageIds ?? [],
    });
    yield* FiberMap.run(
      generations,
      threadId,
      permits
        .withPermits(1)(generate(threadId, pending, attemptedAt))
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : logFailure("agent catch-up failed", cause, {
                  threadId,
                  reason: failureReason(cause),
                }).pipe(
                  Effect.andThen(
                    setEntry(threadId, {
                      version: 1,
                      threadId,
                      catchUp: { ...pending, status: "unavailable", error: failureText(cause) },
                      coveredAt: current?.coveredAt ?? null,
                      attemptedAt,
                      carriedMessageIds: current?.carriedMessageIds ?? [],
                    }),
                  ),
                ),
          ),
        ),
    );
    return pending;
  });

  const refresh = Effect.fn("AgentCatchUp.refresh")(
    function* (threadId: ThreadId) {
      const { app, thread } = yield* readThread(threadId);
      if (!isCatchUpAgent(app)) {
        return yield* new AgentCatchUpError({
          message: "Only a thread pinned as an agent has a catch-up.",
        });
      }
      if (thread.messages.length === 0) {
        return yield* new AgentCatchUpError({ message: "This agent has no messages yet." });
      }
      return yield* begin(threadId, thread);
    },
    Effect.mapError((error) =>
      isAgentCatchUpError(error)
        ? error
        : new AgentCatchUpError({ message: "The agent's messages could not be read." }),
    ),
  );

  const agentThreads = sql<{ readonly thread_id: ThreadId; readonly updated_at: string }>`
    SELECT thread_id, updated_at
    FROM orchestration_v2_projection_threads
    WHERE archived_at IS NULL
      AND deleted_at IS NULL
      AND json_extract(payload_json, '$.pinnedAt') IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);

  const prepareIfDue = Effect.fnUntraced(function* (
    threadId: ThreadId,
    updatedAt: string,
    idle: number,
  ) {
    const now = ms(yield* DateTime.now);
    const parking = parked.get(threadId);
    if (parking?.until != null ? now < parking.until : parking?.updatedAt === updatedAt) return;
    const entry = entries.get(threadId);
    if (entry?.catchUp?.status === "generating") return;
    const park = (until: number | null) => void parked.set(threadId, { updatedAt, until });
    const { app, thread } = yield* readThread(threadId);
    // An agent that never rests would otherwise cost a new catch-up every minute.
    const dueAt = Math.max(
      ms(thread.lastHumanAt) + idle,
      entry?.attemptedAt == null ? 0 : Date.parse(entry.attemptedAt) + idle,
    );
    const covered = entry?.coveredAt == null ? 0 : Date.parse(entry.coveredAt);
    if (thread.activityAt === null || ms(thread.activityAt) <= covered) return park(null);
    if (now < dueAt) return park(dueAt);
    parked.delete(threadId);
    // Until its first check, a provider lists no models, and the attempt would be wasted.
    const instance = yield* instances.getInstance(app.providerInstanceId);
    if (yield* instance?.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) return;
    yield* begin(threadId, thread);
  });

  const logged = (threadId: ThreadId, message: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) => logFailure(message, cause, { threadId }));

  /** Keeps a stored catch-up only while the thread still says what it read. */
  const restore = Effect.gen(function* () {
    const names = yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): string[] => []));
    for (const name of names) {
      const filePath = path.join(directory, name);
      if (!name.endsWith(".json")) continue;
      const entry = decodeEntry(
        yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => "")),
      );
      const kept = yield* Effect.gen(function* () {
        if (Option.isNone(entry)) return false;
        const restoredEntry = withFixedError(entry.value);
        const { catchUp, threadId } = restoredEntry;
        const { app, thread } = yield* readThread(threadId);
        if (restoredEntry !== entry.value && !entries.has(threadId)) {
          yield* persist(threadId, restoredEntry);
        }
        // A refresh that came first owns the file by now.
        if (entries.has(threadId)) return true;
        const present = new Set(thread.messages.map(({ id }) => id));
        const stands =
          catchUp === null ||
          (catchUp.lastHumanMessageId === (thread.lastHuman?.id ?? null) &&
            (catchUp.throughMessageId === null || present.has(catchUp.throughMessageId)) &&
            catchUp.sources.every(({ messageId }) => present.has(messageId)));
        if (!isCatchUpAgent(app) || !stands) return false;
        entries.set(threadId, restoredEntry);
        if (catchUp !== null) yield* PubSub.publish(events, { type: "updated", catchUp });
        return true;
      }).pipe(Effect.orElseSucceed(() => false));
      if (!kept) yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);
    }
  }).pipe(Effect.catchCause((cause) => logFailure("agent catch-ups not restored", cause)));
  const restored = yield* Effect.cached(restore);

  const sweep: AgentCatchUpService["Service"]["sweep"] = Effect.gen(function* () {
    yield* restored;
    const agents = new Set<ThreadId>();
    for (const { thread_id: threadId, updated_at: updatedAt } of yield* agentThreads) {
      const app = yield* projections.findThread(threadId);
      if (app === null || !isCatchUpAgent(app)) continue;
      agents.add(threadId);
      if (idleMs === null) continue;
      yield* prepareIfDue(threadId, updatedAt, idleMs).pipe(
        logged(threadId, "agent catch-up check failed"),
      );
    }
    for (const threadId of entries.keys()) {
      if (!agents.has(threadId)) yield* discard(threadId, { coveredAt: null, forget: true });
    }
  }).pipe(Effect.catchCause((cause) => logFailure("agent catch-up sweep failed", cause)));

  const handle: AgentCatchUpService["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      const { threadId } = event;
      if (event.type === "message.updated") {
        if (!isHumanMessage(event.payload)) return;
        const catchUp = entries.get(threadId)?.catchUp;
        if (
          catchUp == null ||
          event.payload.id === catchUp.lastHumanMessageId ||
          ms(event.payload.createdAt) < Date.parse(catchUp.lastHumanAt)
        ) {
          return;
        }
        yield* discard(threadId, { coveredAt: null });
        return;
      }
      if (event.type === "run.updated") {
        if (event.payload.status !== "rolled_back") return;
        const app = yield* projections.findThread(threadId);
        if (app === null || !isCatchUpAgent(app)) return;
        // A rewind alone spends nothing: only what comes after it is worth a new one.
        yield* discard(threadId, { coveredAt: iso(yield* DateTime.now) });
        return;
      }
      if (
        (event.type === "thread.deleted" ||
          event.type === "thread.archived" ||
          event.type === "thread.settled" ||
          event.type === "thread.unpinned" ||
          event.type === "thread.tags-updated") &&
        entries.has(threadId) &&
        !isCatchUpAgent(event.payload)
      ) {
        yield* discard(threadId, { coveredAt: null, forget: true });
      }
    },
    (effect, event) => effect.pipe(logged(event.threadId, "agent catch-up event not handled")),
  );

  const start: AgentCatchUpService["Service"]["start"] = () =>
    Effect.all(
      [
        forkParked(
          Stream.runForEach(engine.streamDomainEvents, handle).pipe(
            Effect.catchCause((cause) => logFailure("agent catch-up event stream failed", cause)),
          ),
        ),
        forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.asVoid)),
      ],
      { discard: true },
    );

  const list = Effect.sync(() =>
    Array.from(entries.values()).flatMap(({ catchUp }) => (catchUp === null ? [] : [catchUp])),
  );
  const get = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* Effect.sync(() => entries.get(threadId)?.catchUp ?? null);
  });
  return AgentCatchUpService.of({
    list,
    get,
    refresh,
    subscribe: Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the snapshot is read, so no change falls between them.
        const subscription = yield* PubSub.subscribe(events);
        return Stream.concat(
          Stream.fromEffect(
            Effect.map(list, (catchUps): AgentCatchUpEvent => ({ type: "snapshot", catchUps })),
          ),
          Stream.fromSubscription(subscription),
        );
      }),
    ),
    start,
    handle,
    sweep,
  });
});

export const layer = Layer.effect(AgentCatchUpService, make).pipe(
  Layer.provide(ProjectionStore.layer),
);

/** The service, following the server from its start. */
export const layerStarted = Layer.effectDiscard(
  Effect.flatMap(AgentCatchUpService, (service) => service.start()),
).pipe(Layer.provideMerge(layer));
