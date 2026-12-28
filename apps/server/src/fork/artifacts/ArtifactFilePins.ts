import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/** Past this many, the oldest pin gives way, so grants cannot use up the file descriptors. */
export const MAX_PINS = 256;

/** Longer than any clock tick or timestamp rounding, so no later file can share the birth time. */
const SETTLED_AGE_MS = 2_000;

export const PinnedFile = Schema.Struct({
  device: Schema.String,
  inode: Schema.String,
  pinId: Schema.String,
  /** Only when no later file can have it. It answers for the file once the pin is gone. */
  birthtimeMs: Schema.optionalKey(Schema.Finite),
});
export type PinnedFile = typeof PinnedFile.Type;

const birthtimeMsOf = Option.match<number, Date>({
  onNone: () => 0,
  onSome: (birth) => birth.getTime(),
});

/**
 * Tells a file or folder from a later one at the same path. A deleted file's inode number is free
 * for the next file, which can also get the same birth time, so neither is proof. An open handle
 * is: the number stays taken until the handle closes, whatever happens to the path.
 */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const serviceScope = yield* Effect.scope;
  const pins = new Map<string, Scope.Closeable>();

  const hold = Effect.fn("ArtifactFilePins.hold")(function* (
    pinId: string,
    absolutePath: string,
    ttlMs: number,
  ) {
    const scope = yield* Scope.fork(serviceScope);
    const info = yield* Effect.gen(function* () {
      const file = yield* fs.open(absolutePath, { flag: "r", noFollow: true });
      const held = yield* file.stat;
      // Released before the handle closes, so a pin in the map always has its handle open.
      yield* Effect.acquireRelease(
        Effect.sync(() => pins.set(pinId, scope)),
        () => Effect.sync(() => pins.delete(pinId)),
      );
      return held;
    }).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    yield* Scope.close(scope, Exit.void).pipe(Effect.delay(ttlMs), Effect.forkIn(scope));
    for (const [oldestId, oldest] of pins) {
      if (pins.size <= MAX_PINS) break;
      pins.delete(oldestId);
      yield* Scope.close(oldest, Exit.void);
    }
    return info;
  }, Effect.uninterruptible);

  /** Names what is at `absolutePath` now, and holds it open for `ttlMs`. */
  const pin = Effect.fn("ArtifactFilePins.pin")(function* (absolutePath: string, ttlMs: number) {
    const pinId = yield* randomUuidV4;
    // A Windows file id includes a reuse count, and an open handle there blocks folder renames.
    const reusesInodes = platform !== "win32";
    const info = yield* reusesInodes ? hold(pinId, absolutePath, ttlMs) : fs.lstat(absolutePath);
    const birthtimeMs = birthtimeMsOf(info.birthtime);
    const age = (yield* Clock.currentTimeMillis) - birthtimeMs;
    const settled = birthtimeMs > 0 && age >= SETTLED_AGE_MS;
    return {
      device: String(info.dev),
      inode: Option.match(info.ino, { onNone: () => "", onSome: String }),
      pinId,
      ...(settled || !reusesInodes ? { birthtimeMs } : {}),
    } satisfies PinnedFile;
  });

  /** Whether `absolutePath` still holds what `pinned` was made for, edited or not. */
  const holds = Effect.fn("ArtifactFilePins.holds")(function* (
    absolutePath: string,
    pinned: PinnedFile,
  ) {
    const found = yield* fs.lstat(absolutePath).pipe(Effect.option);
    if (Option.isNone(found) || Option.isNone(found.value.ino)) return false;
    const { birthtime, dev, ino } = found.value;
    if (String(dev) !== pinned.device || String(ino.value) !== pinned.inode) return false;
    return pins.has(pinned.pinId) || birthtimeMsOf(birthtime) === pinned.birthtimeMs;
  });

  return { pin, holds };
});
