/**
 * Boat for tests: the real `BoatService` and `BoatCli` over `fakeLimBoat.mjs`, which a test steers
 * and whose calls it reads back. Nothing reaches Boat.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatSetupState, BoatTemplate } from "@t3tools/contracts/fork/boat";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as BoatCli from "../src/fork/boat/BoatCli.ts";
import * as BoatService from "../src/fork/boat/BoatService.ts";
import * as ForkSettings from "../src/fork/ForkSettings.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../src/processRunner.ts";

const FAKE_LIM_BOAT = new URL("./fakeLimBoat.mjs", import.meta.url).pathname;

/** What the stand-in does on its next calls; each write replaces the last. */
export interface BoatControl {
  /** False refuses the repo: `templates` and `status` say so, and `start` exits 119. */
  readonly approved?: boolean;
  /** `unsupported` is the CLI from before templates, which knows no such command. */
  readonly templates?: ReadonlyArray<BoatTemplate> | "unsupported";
  /** Prints the templates as a bare list, as an early build did. */
  readonly bareList?: boolean;
  /** By command. A failed `start` leaves its box only with `keepsBox`. */
  readonly fail?: Readonly<
    Record<
      string,
      {
        readonly exit: number;
        readonly stderr: string;
        /** Printed before the reason. */
        readonly notes?: string;
        readonly keepsBox?: boolean;
      }
    >
  >;
  /** How long `start` takes, spread over its progress notes. */
  readonly delayMs?: number;
}

export interface BoatCall {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly owner: ThreadId | null;
  readonly threadId: ThreadId | null;
}

export interface FakeBox {
  readonly box: string;
  readonly state: string;
  readonly template: string | null;
  readonly setup: BoatSetupState | null;
}

const json = <S extends Schema.Top>(schema: S) => Schema.fromJsonString(schema);
const decodeCall = Schema.decodeUnknownSync(json(Schema.Unknown));
const encodeControl = Schema.encodeSync(json(Schema.Unknown));

/** A stand-in with no boxes, for a directory that lasts as long as the scope. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "fake-boat-" }),
  );
  const bin = path.join(dir, "lim-boat");
  const skill = path.join(dir, "SKILL.md");
  yield* fileSystem.writeFileString(skill, "# Boat\n");
  yield* fileSystem.writeFileString(
    bin,
    `#!/bin/sh\nFAKE_LIM_BOAT_DIR='${dir}' exec '${process.execPath}' '${FAKE_LIM_BOAT}' "$@"\n`,
  );
  yield* fileSystem.chmod(bin, 0o755);

  const read = (name: string, fallback: string) =>
    fileSystem.readFileString(path.join(dir, name)).pipe(Effect.orElseSucceed(() => fallback));
  const boxes = read("boxes.json", "{}").pipe(
    Effect.map((text) => decodeCall(text) as Readonly<Record<string, FakeBox>>),
  );
  const layerEnvironment = Layer.succeed(HostProcess.Environment, {
    ...process.env,
    T3CODE_LIM_BOAT_BIN: bin,
    T3CODE_BOAT_SKILL_PATH: skill,
  });
  return {
    skill,
    layerEnvironment,
    control: (control: BoatControl) =>
      fileSystem
        .writeFileString(path.join(dir, "control.json"), encodeControl(control))
        .pipe(Effect.orDie),
    calls: read("calls.jsonl", "").pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => decodeCall(line) as BoatCall),
      ),
    ),
    /** Live boxes by the checkout they serve. */
    boxes,
    /** What time or another agent does to a box: `null` deletes it. */
    changeBox: (checkout: string, change: Partial<FakeBox> | null) =>
      Effect.gen(function* () {
        const next: Record<string, FakeBox> = { ...(yield* boxes) };
        const current = next[checkout];
        if (current === undefined) return yield* Effect.die(`no box for ${checkout}`);
        if (change === null) delete next[checkout];
        else next[checkout] = { ...current, ...change };
        yield* fileSystem
          .writeFileString(path.join(dir, "boxes.json"), encodeControl(next))
          .pipe(Effect.orDie);
      }),
    /** Boat's services over this stand-in. The caller provides the database and settings. */
    layer: BoatService.layer.pipe(
      Layer.provideMerge(ForkSettings.layer),
      Layer.provide(
        Layer.mergeAll(BoatCli.layer.pipe(Layer.provide(ProcessRunner.layer)), ProjectStore.layer),
      ),
      Layer.provide(layerEnvironment),
    ),
  };
});
export type BoatStandIn = Effect.Success<typeof make>;
