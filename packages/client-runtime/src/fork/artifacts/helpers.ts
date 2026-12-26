import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ArtifactError,
  ArtifactErrorCode,
  type ArtifactListResult,
  type ArtifactPresentEvent,
  type ArtifactSummary,
} from "@t3tools/contracts/fork/artifacts";
import * as Schema from "effect/Schema";

/** A refusal from the server, or a request that never reached it (`unavailable`). */
export class ArtifactRequestError extends Schema.TaggedError<ArtifactRequestError>()(
  "ArtifactRequestError",
  {
    code: Schema.Union([ArtifactErrorCode, Schema.Literal("unavailable")]),
    message: Schema.String,
    currentRevision: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isArtifactError = Schema.is(ArtifactError);
const isArtifactRequestError = Schema.is(ArtifactRequestError);

export function toArtifactRequestError(error: unknown): ArtifactRequestError {
  if (isArtifactRequestError(error)) return error;
  if (isArtifactError(error)) {
    return new ArtifactRequestError({
      code: error.code,
      message: error.message,
      currentRevision: error.currentRevision,
      cause: error,
    });
  }
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "The server could not be reached.";
  return new ArtifactRequestError({ code: "unavailable", message, cause: error });
}

/** Every artifact in the project, read page by page so a large library is never cut short. */
export async function listAllPages(
  fetchPage: (cursor: string | null) => Promise<ArtifactListResult>,
): Promise<ArtifactListResult> {
  const items: ArtifactSummary[] = [];
  let cursor: string | null = null;
  let totalCount = 0;
  do {
    const page: ArtifactListResult = await fetchPage(cursor);
    items.push(...page.items);
    totalCount = page.totalCount;
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { items, nextCursor: null, totalCount };
}

export interface ArtifactUploadTarget {
  readonly projectId: ProjectId;
  readonly path: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  /** Unpacks a `.zip` into a site whose folder is `path`. */
  readonly extractZip?: boolean | undefined;
  readonly threadId?: ThreadId | undefined;
}

/** The query string of `POST /api/artifacts/upload`. */
export function uploadQuery(input: ArtifactUploadTarget): URLSearchParams {
  const params = new URLSearchParams({ projectId: input.projectId, path: input.path });
  if (input.title) params.set("title", input.title);
  if (input.description) params.set("description", input.description);
  if (input.extractZip) params.set("extractZip", "1");
  if (input.threadId) params.set("threadId", input.threadId);
  return params;
}

/**
 * Whether an agent's `artifact_show` may open the library now: only over the thread on screen,
 * while the app is visible, and never over a library that is already open.
 */
export function canPresent(
  state: { readonly open: boolean; readonly foregroundThread: ScopedThreadRef | null },
  environmentId: EnvironmentId,
  event: Pick<ArtifactPresentEvent, "threadId">,
  isVisible: boolean,
): boolean {
  const thread = state.foregroundThread;
  return (
    isVisible &&
    !state.open &&
    thread !== null &&
    thread.environmentId === environmentId &&
    thread.threadId === event.threadId
  );
}
