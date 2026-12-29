/**
 * Posts one short pointer to one fixed thread when a provider's own safety check refuses a turn.
 * It never writes to the refused thread. Its logs carry ids and an error's type name, never an
 * error's message, which can quote the provider.
 */
import { CommandId, MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { errorTag } from "@t3tools/shared/observability";
import {
  latestExecutedRun,
  latestRootProviderFailureItem,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { matchRefusal } from "./providerRefusalSignatures.ts";

/**
 * Core writes a failed run again later, such as when its checkpoint or a delegated child lands. For
 * a run refused before this process started, that must not report an old refusal as new.
 */
const REFUSAL_MAX_AGE = Duration.minutes(10);

export class ProviderRefusalAlert extends Context.Service<
  ProviderRefusalAlert,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/fork/ProviderRefusalAlert") {}

interface Refusal {
  readonly signatureId: string;
  readonly driver: ProviderDriverKind;
}

interface RefusalIncident extends Refusal {
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly completedAt: DateTime.Utc;
}

const errorType = (cause: Cause.Cause<unknown>) => errorTag(Cause.squash(cause));

const parentOf = ({ lineage, delegatedFrom }: OrchestrationV2AppThread) => {
  if (lineage.relationshipToParent === "subagent") return lineage.parentThreadId;
  return delegatedFrom == null
    ? null
    : `${delegatedFrom.threadId} (environment ${delegatedFrom.environmentId})`;
};

const pointer = ({ thread, run, completedAt, driver, signatureId }: RefusalIncident) => {
  const parent = parentOf(thread);
  return [
    "Automated notice from T3 Code. The user did not send this.",
    "A provider's safety check refused a turn.",
    `Thread: ${thread.id}`,
    ...(parent === null ? [] : [`Parent thread: ${parent}`]),
    `Run: ${run.ordinal} (${run.id})`,
    `Time: ${DateTime.formatIso(completedAt)}`,
    `Provider: ${run.providerInstanceId} (${driver}), model ${run.modelSelection.model}`,
    `Matched: ${signatureId}`,
  ].join("\n");
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const recipient = yield* Config.String("T3CODE_PROVIDER_REFUSAL_ALERT_THREAD").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map((value) =>
      value.pipe(
        Option.map((id) => id.trim()),
        Option.filter((id) => id.length > 0),
        Option.map((id) => ThreadId.make(id)),
      ),
    ),
  );

  const decidedRuns = new Set<RunId>();

  const refusalOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    if (run.status !== "failed") return null;
    const { turnItems, providerThreads } = yield* threads.getThreadRecords(
      run.threadId,
      ["turnItems", "providerThreads"],
      { turnItemRunIds: [run.id], turnItemTypes: ["error"] },
    );
    const item = latestRootProviderFailureItem(run, turnItems);
    if (item === null) return null;
    const driver = providerThreads.find(({ id }) => id === item.providerThreadId)?.driver;
    if (driver === undefined) return null;
    const signatureId = matchRefusal(item.failure, driver);
    return signatureId === null ? null : ({ signatureId, driver } satisfies Refusal);
  });

  const notify = Effect.fnUntraced(function* (to: ThreadId, incident: RefusalIncident) {
    const { thread, run, signatureId } = incident;
    const ids = { threadId: thread.id, runId: run.id, recipientThreadId: to, signatureId };
    if (thread.id === to) {
      yield* Effect.logInfo("provider refusal alert's own recipient was refused", ids);
      return;
    }
    const key = `fork-provider-refusal:${thread.id}:${run.id}`;
    yield* threads.getThreadRecords(to, []).pipe(
      Effect.flatMap(({ thread: { projectId } }) =>
        threads.sendToThread({
          projectId,
          threadId: to,
          commandId: CommandId.make(`server:${key}`),
          messageId: MessageId.make(`message:${key}`),
          text: pointer(incident),
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "server",
        }),
      ),
      Effect.andThen(Effect.logInfo("provider refusal alert sent", ids)),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider refusal alert not delivered", {
          ...ids,
          error: errorType(cause),
        }),
      ),
    );
  });

  const handle: ProviderRefusalAlert["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (Option.isNone(recipient) || event.type !== "run.updated") return;
      const run = event.payload;
      if (decidedRuns.has(run.id)) return;
      if (
        run.completedAt !== null &&
        Duration.isGreaterThan(
          DateTime.distance(run.completedAt, event.occurredAt),
          REFUSAL_MAX_AGE,
        )
      ) {
        return;
      }
      const refusal = yield* refusalOf(run);
      if (refusal === null) return;
      decidedRuns.add(run.id);
      const { thread, runs } = yield* threads.getThreadRecords(run.threadId, ["runs"]);
      const previous = latestExecutedRun(runs.filter((other) => runRanAfter(run, other)));
      if (previous !== null && (yield* refusalOf(previous)) !== null) return;
      yield* notify(recipient.value, {
        ...refusal,
        thread,
        run,
        completedAt: run.completedAt ?? event.occurredAt,
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider refusal event not handled", {
            threadId: event.threadId,
            runId: event.runId,
            error: errorType(cause),
          }),
        ),
      ),
  );

  const checkRecipient = (recipientThreadId: ThreadId) =>
    threads.getThreadRecords(recipientThreadId, []).pipe(
      Effect.andThen(Effect.logInfo("provider refusal alert is on", { recipientThreadId })),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider refusal alert's recipient could not be read", {
          recipientThreadId,
          error: errorType(cause),
        }),
      ),
    );

  const start: ProviderRefusalAlert["Service"]["start"] = () =>
    Option.isNone(recipient)
      ? Effect.logInfo(
          "provider refusal alert is off: T3CODE_PROVIDER_REFUSAL_ALERT_THREAD is not set",
        )
      : Effect.all(
          [
            forkParked(
              Stream.runForEach(threads.streamDomainEvents, handle).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider refusal event stream failed", {
                    error: errorType(cause),
                  }),
                ),
              ),
            ),
            forkParked(checkRecipient(recipient.value)),
          ],
          { discard: true },
        );

  return ProviderRefusalAlert.of({ start, handle });
});

export const layer = Layer.effect(ProviderRefusalAlert, make);

export const layerStart = Layer.effectDiscard(
  Effect.flatMap(ProviderRefusalAlert, (service) => service.start()),
).pipe(Layer.provide(layer));
