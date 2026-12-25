import { assert, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../../processRunner.ts";
import { createZipBuffer, extractZipEntries, type ZipEntry } from "./ArtifactZip.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const entry = (relativePath: string, text: string): ZipEntry => ({
  relativePath,
  bytes: encoder.encode(text),
});

const failureOf = (zip: Uint8Array, options?: Parameters<typeof extractZipEntries>[1]) =>
  extractZipEntries(zip, options).pipe(
    Effect.match({
      onFailure: (error) => `${error.code}: ${error.message}`,
      onSuccess: () => "extracted",
    }),
  );

const centralDirectoryOffset = (zip: Uint8Array) =>
  Buffer.from(zip).readUInt32LE(zip.length - 22 + 16);

const withExternalAttributes = (zip: Uint8Array, attributes: number) => {
  const patched = Buffer.from(zip);
  patched.writeUInt32LE(attributes >>> 0, centralDirectoryOffset(zip) + 38);
  return new Uint8Array(patched);
};

const withClaimedSize = (zip: Uint8Array, size: number) => {
  const patched = Buffer.from(zip);
  patched.writeUInt32LE(size, 22);
  patched.writeUInt32LE(size, centralDirectoryOffset(zip) + 24);
  return new Uint8Array(patched);
};

const layer = Layer.mergeAll(
  NodeServices.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

it.layer(layer)("artifact zips", (it) => {
  it.effect("round-trips files through yauzl byte for byte, deterministically", () =>
    Effect.gen(function* () {
      const binary = new Uint8Array(4096).map((_, index) => (index * 31) % 256);
      const entries: ReadonlyArray<ZipEntry> = [
        entry("site/index.html", "<title>Trip</title>"),
        entry("site/assets/été.txt", "résumé ".repeat(200)),
        { relativePath: "site/map.png", bytes: binary },
        entry("site/empty.txt", ""),
      ];
      const zip = createZipBuffer(entries);
      expect(Buffer.from(createZipBuffer([...entries].reverse())).equals(Buffer.from(zip))).toBe(
        true,
      );
      const extracted = yield* extractZipEntries(zip);
      expect(extracted.map((item) => item.relativePath)).toEqual([
        "site/assets/été.txt",
        "site/empty.txt",
        "site/index.html",
        "site/map.png",
      ]);
      expect(Buffer.from(extracted[3]!.bytes).equals(Buffer.from(binary))).toBe(true);
      expect(decoder.decode(extracted[0]!.bytes)).toBe("résumé ".repeat(200));
    }),
  );

  it.effect("writes zips the standard unzip tool reads, and reads zips the zip tool writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = yield* ProcessRunner.ProcessRunner;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-zip-cli-" });
      const zipPath = path.join(dir, "ours.zip");
      yield* fs.writeFile(
        zipPath,
        createZipBuffer([entry("site/index.html", "<p>hi</p>"), entry("site/app.js", "go()")]),
      );
      const tested = yield* processes.run({ command: "unzip", args: ["-tq", zipPath] });
      expect(tested.code).toBe(0);
      const listed = yield* processes.run({ command: "unzip", args: ["-Z1", zipPath] });
      expect(listed.stdout.trim().split("\n").toSorted()).toEqual([
        "site/app.js",
        "site/index.html",
      ]);
      const printed = yield* processes.run({
        command: "unzip",
        args: ["-p", zipPath, "site/app.js"],
      });
      expect(printed.stdout).toBe("go()");

      const source = path.join(dir, "trip");
      yield* fs.makeDirectory(path.join(source, "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(source, "index.html"), "<title>Zipped</title>");
      yield* fs.writeFileString(path.join(source, "assets", "a.css"), "body{}");
      const theirs = path.join(dir, "theirs.zip");
      const zipped = yield* processes.run({
        command: "zip",
        args: ["-qr", theirs, "trip"],
        cwd: dir,
      });
      expect(zipped.code).toBe(0);
      const extracted = yield* extractZipEntries(yield* fs.readFile(theirs), {
        stripSingleRootDir: true,
      });
      expect(extracted.map((item) => item.relativePath).toSorted()).toEqual([
        "assets/a.css",
        "index.html",
      ]);
    }),
  );

  it.effect("refuses zip-slip names and reserved folders", () =>
    Effect.gen(function* () {
      for (const name of [
        "../evil.txt",
        "site/../../evil.txt",
        "/etc/passwd",
        "C:/evil.txt",
        ".git/config",
        "site/.git/hooks/post-checkout",
        "site/.t3-artifacts/meta.json",
        ".git/",
      ]) {
        const outcome = yield* failureOf(
          createZipBuffer([entry("index.html", "ok"), entry(name, "x")]),
        );
        expect(outcome.startsWith("zip_invalid"), `${name}: ${outcome}`).toBe(true);
      }
      const backslash = yield* failureOf(createZipBuffer([entry("..\\evil.txt", "x")]));
      expect(backslash.startsWith("zip_invalid")).toBe(true);
    }),
  );

  it.effect("refuses symlink entries", () =>
    Effect.gen(function* () {
      const zip = withExternalAttributes(
        createZipBuffer([entry("link", "/etc/passwd")]),
        0o120777 << 16,
      );
      const outcome = yield* failureOf(zip);
      expect(outcome).toContain("symbolic link");
    }),
  );

  it.effect("refuses more than 500 entries", () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 501 }, (_, index) => entry(`f/${index}.txt`, "x"));
      expect(yield* failureOf(createZipBuffer(many))).toContain("501 entries");
      expect((yield* extractZipEntries(createZipBuffer(many.slice(0, 500)))).length).toBe(500);
    }),
  );

  it.effect("stops at 50 MB of inflated output, counting bytes as they inflate", () =>
    Effect.gen(function* () {
      const bomb = createZipBuffer([
        { relativePath: "zeros.bin", bytes: new Uint8Array(50 * 1024 * 1024 + 1) },
      ]);
      expect(bomb.length).toBeLessThan(1024 * 1024);
      expect(yield* failureOf(bomb)).toContain("limit");

      const spread = createZipBuffer(
        Array.from({ length: 4 }, (_, index) => ({
          relativePath: `part-${index}.bin`,
          bytes: new Uint8Array(400),
        })),
      );
      expect(yield* failureOf(spread, { maxTotalBytes: 1000 })).toContain("limit");
      expect((yield* extractZipEntries(spread, { maxTotalBytes: 1600 })).length).toBe(4);

      const lying = withClaimedSize(
        createZipBuffer([{ relativePath: "small.bin", bytes: new Uint8Array(100_000) }]),
        10,
      );
      expect((yield* failureOf(lying)).startsWith("zip_invalid")).toBe(true);
    }),
  );

  it.effect("unwraps one top folder only when it holds index.html", () =>
    Effect.gen(function* () {
      const site = yield* extractZipEntries(
        createZipBuffer([entry("trip/index.html", "a"), entry("trip/js/app.js", "b")]),
        { stripSingleRootDir: true },
      );
      expect(site.map((item) => item.relativePath)).toEqual(["index.html", "js/app.js"]);

      const notSite = yield* extractZipEntries(
        createZipBuffer([entry("notes/readme.md", "a"), entry("notes/todo.md", "b")]),
        { stripSingleRootDir: true },
      );
      expect(notSite.map((item) => item.relativePath)).toEqual([
        "notes/readme.md",
        "notes/todo.md",
      ]);

      const twoRoots = yield* extractZipEntries(
        createZipBuffer([entry("a/index.html", "a"), entry("b/index.html", "b")]),
        { stripSingleRootDir: true },
      );
      expect(twoRoots.map((item) => item.relativePath)).toEqual(["a/index.html", "b/index.html"]);

      const kept = yield* extractZipEntries(createZipBuffer([entry("trip/index.html", "a")]));
      expect(kept.map((item) => item.relativePath)).toEqual(["trip/index.html"]);
    }),
  );

  it.effect("refuses an entry repeated, or a file that is also a folder", () =>
    Effect.gen(function* () {
      expect(
        yield* failureOf(createZipBuffer([entry("a.txt", "1"), entry("a.txt", "2")])),
      ).toContain("more than once");
      expect(yield* failureOf(createZipBuffer([entry("a", "1"), entry("a/b.txt", "2")]))).toContain(
        "more than once",
      );
      assert((yield* failureOf(new Uint8Array([1, 2, 3, 4]))).startsWith("zip_invalid"));
    }),
  );
});
