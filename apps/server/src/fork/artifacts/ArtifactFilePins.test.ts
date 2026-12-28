import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ArtifactFilePins from "./ArtifactFilePins.ts";
import { layerWithoutBirthtimes } from "./Artifacts.testkit.ts";

const TTL_MS = 60_000;

const harness = Effect.gen(function* () {
  const real = yield* FileSystem.FileSystem;
  const dir = yield* real.makeTempDirectoryScoped({ prefix: "t3-artifact-pins-" });
  const handles = { open: 0 };
  const fs = FileSystem.FileSystem.of({
    ...real,
    open: (path, options) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          handles.open += 1;
        }),
        () =>
          Effect.sync(() => {
            handles.open -= 1;
          }),
      ).pipe(Effect.andThen(real.open(path, options))),
  });
  const file = `${dir}/drop.html`;
  const site = `${dir}/site`;
  const write = Effect.fn("write")(function* (text: string) {
    yield* fs.writeFileString(file, text);
    yield* fs.makeDirectory(site, { recursive: true });
    yield* fs.writeFileString(`${site}/index.html`, text);
  });
  const remove = fs.remove(file).pipe(Effect.andThen(fs.remove(site, { recursive: true })));
  /** The pins of one server run, until `scope` closes. */
  const start = Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const pins = yield* ArtifactFilePins.make.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Scope.provide(scope),
    );
    return { ...pins, stop: Scope.close(scope, Exit.void) };
  });
  const births = Effect.forEach([file, site], (path) =>
    Effect.map(real.stat(path), (info) => Option.getOrThrow(info.birthtime).getTime()),
  );
  /** Moves the clock to `ageMs` after the file and the site were made. */
  const ageTo = (ageMs: number) =>
    Effect.flatMap(births, (times) => TestClock.setTime(Math.max(...times) + ageMs));
  return { fs, dir, file, site, handles, write, remove, start, births, ageTo };
});

const run = <A, E>(
  body: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
  platform: typeof layerWithoutBirthtimes = NodeServices.layer,
) => body.pipe(Effect.scoped, Effect.provide(platform));

describe("artifact file pins", () => {
  it.effect.each([
    ["birth times", NodeServices.layer],
    ["no birth times", layerWithoutBirthtimes],
  ] as const)("tells a replacement from the pinned file or folder, with %s", ([, platform]) =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const pins = yield* h.start;
        for (let round = 0; round < 100; round++) {
          yield* h.write("first");
          const pinned = [
            [h.file, yield* pins.pin(h.file, TTL_MS)],
            [h.site, yield* pins.pin(h.site, TTL_MS)],
          ] as const;
          yield* h.write("edited");
          yield* h.fs.writeFileString(`${h.site}/extra.js`, "added()");
          for (const [path, pin] of pinned) expect(yield* pins.holds(path, pin)).toBe(true);

          yield* h.remove;
          for (const [path, pin] of pinned) expect(yield* pins.holds(path, pin)).toBe(false);
          yield* h.write("replacement");
          for (const [path, pin] of pinned) expect(yield* pins.holds(path, pin)).toBe(false);
          yield* h.remove;
        }
      }),
      platform,
    ),
  );

  it.effect("follows a file only while it is at the path it was pinned at", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const pins = yield* h.start;
        yield* h.write("first");
        const pin = yield* pins.pin(h.file, TTL_MS);
        yield* h.fs.rename(h.file, `${h.dir}/kept.html`);
        yield* h.fs.writeFileString(h.file, "another");
        expect(yield* pins.holds(h.file, pin)).toBe(false);
        yield* h.fs.remove(h.file);
        yield* h.fs.symlink(`${h.dir}/kept.html`, h.file);
        expect(yield* pins.holds(h.file, pin)).toBe(false);
        expect(Exit.isFailure(yield* Effect.exit(pins.pin(h.file, TTL_MS)))).toBe(true);
        expect(h.handles.open).toBe(1);
      }),
    ),
  );

  it.effect("closes each handle when its time is up, and the rest with the service", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const pins = yield* h.start;
        yield* h.write("first");
        const short = yield* pins.pin(h.file, TTL_MS);
        const long = yield* pins.pin(h.file, TTL_MS * 2);
        yield* pins.pin(h.site, TTL_MS * 2);
        expect(h.handles.open).toBe(3);
        yield* TestClock.adjust(TTL_MS);
        expect(yield* pins.holds(h.file, short)).toBe(false);
        // The expired handle closes in the background.
        yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => h.handles.open === 2 }));
        expect(yield* pins.holds(h.file, long)).toBe(true);
        yield* pins.stop;
        expect(h.handles.open).toBe(0);
      }),
    ),
  );

  it.effect("holds a bounded number of handles, letting the oldest go first", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const pins = yield* h.start;
        yield* h.write("first");
        const pinned = yield* Effect.forEach(
          Array.from({ length: ArtifactFilePins.MAX_PINS + 2 }),
          () => pins.pin(h.file, TTL_MS),
        );
        expect(h.handles.open).toBe(ArtifactFilePins.MAX_PINS);
        const held = yield* Effect.forEach(pinned, (pin) => pins.holds(h.file, pin));
        expect(held.slice(0, 3)).toEqual([false, false, true]);
        expect(held.at(-1)).toBe(true);
      }),
    ),
  );

  it.effect("after a restart, answers only for a file older than any replacement could be", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const before = yield* h.start;
        yield* h.write("first");
        yield* h.ageTo(1_000);
        const fresh = yield* before.pin(h.file, TTL_MS);
        yield* h.ageTo(5_000);
        const settledFile = yield* before.pin(h.file, TTL_MS);
        const settledSite = yield* before.pin(h.site, TTL_MS);
        yield* before.stop;

        const after = yield* h.start;
        yield* h.write("edited");
        expect(yield* after.holds(h.file, fresh)).toBe(false);
        expect(yield* after.holds(h.file, settledFile)).toBe(true);
        expect(yield* after.holds(h.site, settledSite)).toBe(true);
        expect(h.handles.open).toBe(0);

        const born = yield* h.births;
        yield* h.remove.pipe(
          Effect.andThen(h.write("replacement")),
          Effect.andThen(h.births),
          Effect.repeat({ until: (now) => now.every((time, index) => time !== born[index]) }),
        );
        yield* after.pin(h.file, TTL_MS);
        yield* after.pin(h.site, TTL_MS);
        expect(yield* after.holds(h.file, fresh)).toBe(false);
        expect(yield* after.holds(h.file, settledFile)).toBe(false);
        expect(yield* after.holds(h.site, settledSite)).toBe(false);
      }),
    ),
  );

  it.effect("opens no handle on Windows, whose file ids never repeat", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const pins = yield* h.start;
        yield* h.write("first");
        const pin = yield* pins.pin(h.site, TTL_MS);
        expect(h.handles.open).toBe(0);
        yield* h.write("edited");
        expect(yield* pins.holds(h.site, pin)).toBe(true);
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    ),
  );
});
