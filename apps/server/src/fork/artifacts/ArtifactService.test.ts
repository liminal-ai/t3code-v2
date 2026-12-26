import { assert, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactCreateInput, ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ArtifactConfigStore from "./ArtifactConfigStore.ts";
import * as ArtifactGit from "./ArtifactGit.ts";
import * as ArtifactService from "./ArtifactService.ts";
import { LEE, PATRICK, makeGhMock, registerProject } from "./Artifacts.testkit.ts";
import { createZipBuffer, extractZipEntries } from "./ArtifactZip.ts";

const FAMILY = ProjectId.make("family");
const WORK = ProjectId.make("work");
const WORKSHOP = ProjectId.make("workshop");
const T1 = ThreadId.make("thread-one");
const T2 = ThreadId.make("thread-two");
const decoder = new TextDecoder();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3, 255]);

const makeLayer = () => {
  const gh = makeGhMock();
  const layer = ArtifactService.layer.pipe(
    Layer.provideMerge(ArtifactConfigStore.layer),
    Layer.provideMerge(ArtifactGit.layer({ allowLocalRemotes: true })),
    Layer.provideMerge(gh.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-artifact-service-" })),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeServices.layer),
  );
  return { gh: gh.mock, layer };
};

const harness = Effect.gen(function* () {
  const service = yield* ArtifactService.ArtifactService;
  const config = yield* ServerConfig.ServerConfig;
  const runner = yield* ArtifactGit.ArtifactCommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDir = (projectId: string) => path.join(config.artifactsDir, "projects", projectId);
  const onDisk = (projectId: string, file: string) =>
    path.join(projectDir(projectId), ...file.split("/"));
  const create = (
    file: string,
    content: string,
    extra: Partial<Omit<ArtifactCreateInput, "path" | "content">> = {},
  ) => service.create({ projectId: FAMILY, path: file, content, actor: PATRICK, ...extra });
  const site = (file: string, files: Record<string, string>, projectId: ProjectId = FAMILY) =>
    service.create({
      projectId,
      path: file,
      siteFiles: Object.entries(files).map(([relativePath, content]) => ({
        relativePath,
        content,
      })),
      actor: PATRICK,
    });
  const listAll = (projectId: ProjectId = FAMILY) => service.list({ projectId, limit: 500 });
  const paths = (items: ReadonlyArray<ArtifactSummary>) => items.map((item) => item.path);
  const writeOutOfBand = (file: string, text: string) =>
    Effect.gen(function* () {
      const absolute = onDisk("family", file);
      yield* fs.makeDirectory(path.dirname(absolute), { recursive: true });
      yield* fs.writeFileString(absolute, text);
    });
  const gitText = (projectId: string, args: ReadonlyArray<string>) =>
    runner
      .run({ command: "git", args, cwd: projectDir(projectId) })
      .pipe(Effect.map((result) => decoder.decode(result.stdout).trim()));
  /** Writes `file` and commits it with plain Git, as an edit made outside T3 would be. */
  const commitByHand = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* writeOutOfBand(file, text);
      yield* gitText("family", ["add", "-f", "--", file]);
      yield* gitText("family", [
        "-c",
        "user.name=Hand",
        "-c",
        "user.email=hand@t3.local",
        "commit",
        "-q",
        "-m",
        `by hand: ${file}`,
      ]);
      return yield* gitText("family", ["rev-parse", "HEAD"]);
    });
  return {
    service,
    config,
    fs,
    path,
    projectDir,
    onDisk,
    create,
    site,
    listAll,
    paths,
    writeOutOfBand,
    gitText,
    commitByHand,
  };
});

const codeOf = <A>(effect: Effect.Effect<A, { readonly code: string }>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "ok" }));

const withService = <A, E>(
  body: Effect.Effect<
    A,
    E,
    | ArtifactService.ArtifactService
    | ServerConfig.ServerConfig
    | ArtifactGit.ArtifactCommandRunner
    | FileSystem.FileSystem
    | Path.Path
  >,
) => body.pipe(Effect.provide(makeLayer().layer));

it.effect(
  "creates artifacts with fresh ids, commits them with the actor, and lists nested folders",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const packing = yield* h.create(
          "trips/florida/packing-checklist.md",
          "# Packing Checklist\n\n- [ ] sunscreen\n",
        );
        assert(packing.artifactId !== null);
        expect(packing.artifactId).toMatch(/^art_[0-9a-f-]{36}$/);
        expect(packing).toMatchObject({
          key: packing.artifactId,
          projectId: FAMILY,
          path: "trips/florida/packing-checklist.md",
          folder: "trips/florida",
          title: "Packing Checklist",
          description: null,
          kind: "markdown",
          mimeType: "text/markdown",
          viewerPath: `/artifacts/family/trips/florida/packing-checklist.md?id=${packing.artifactId}`,
          directPath: `/api/artifacts/direct/family/trips/florida/packing-checklist.md?id=${packing.artifactId}`,
        });
        expect(packing.revision).toMatch(/^[0-9a-f]{40}$/);
        expect(packing.createdByThreadId).toBeUndefined();

        const budget = yield* h.create("budget.csv", "item,cost\n", {
          title: "Trip budget",
          description: "Shared costs for Florida",
        });
        expect([budget.title, budget.description, budget.kind]).toEqual([
          "Trip budget",
          "Shared costs for Florida",
          "csv",
        ]);
        expect(budget.artifactId).not.toBe(packing.artifactId);

        const history = yield* h.service.history({ projectId: FAMILY, key: packing.key });
        expect(history.map((entry) => [entry.authorName, entry.message])).toEqual([
          ["Patrick", "Create trips/florida/packing-checklist.md"],
        ]);

        const meta = JSON.parse(
          yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json")),
        );
        expect(meta.artifacts[packing.artifactId].path).toBe("trips/florida/packing-checklist.md");
        expect(meta.artifacts[budget.artifactId!]).toMatchObject({
          title: "Trip budget",
          description: "Shared costs for Florida",
        });
        expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");
        expect(yield* h.gitText("family", ["ls-files"])).toBe(
          [".t3-artifacts/meta.json", "budget.csv", "trips/florida/packing-checklist.md"].join(
            "\n",
          ),
        );

        expect(h.paths((yield* h.listAll()).items)).toEqual([
          "budget.csv",
          "trips/florida/packing-checklist.md",
        ]);
        expect(yield* codeOf(h.create("budget.csv", "again"))).toBe("already_exists");
        for (const bad of [
          "../escape.md",
          ".git/config",
          ".t3-artifacts/meta.json",
          "a\\b.md",
          "/abs.md",
        ]) {
          expect(yield* codeOf(h.create(bad, "x")), bad).toBe("invalid_path");
        }
        expect(
          yield* codeOf(h.service.create({ projectId: FAMILY, path: "x.md", actor: PATRICK })),
        ).toBe("invalid_input");
        expect(
          yield* codeOf(
            h.service.create({
              projectId: ProjectId.make("../evil"),
              path: "x.md",
              content: "x",
              actor: PATRICK,
            }),
          ),
        ).toBe("invalid_input");
      }),
    ),
);

it.effect("reads never change files, the manifest, or history", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const listed = yield* h.service.list({ projectId: WORK });
      expect(listed).toEqual({ items: [], nextCursor: null, totalCount: 0 });
      expect(yield* h.fs.exists(h.projectDir("work"))).toBe(false);
      expect(yield* codeOf(h.service.get({ projectId: WORK, key: "path:a.md" }))).toBe("not_found");
      expect(yield* h.fs.exists(h.projectDir("work"))).toBe(false);

      const note = yield* h.create("note.md", "# Note");
      yield* h.writeOutOfBand("inbox/untracked.md", "# Dropped in");
      const metaBefore = yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json"));
      const headBefore = yield* h.gitText("family", ["rev-parse", "HEAD"]);

      const all = yield* h.listAll();
      const untracked = all.items.find((item) => item.path === "inbox/untracked.md");
      expect(untracked).toMatchObject({
        key: "path:inbox/untracked.md",
        artifactId: null,
        title: "Dropped in",
        directPath: "/api/artifacts/direct/family/inbox/untracked.md",
      });
      expect(untracked?.revision).toMatch(/^dirty:[0-9a-f]{16}$/);
      const read = yield* h.service.get({ projectId: FAMILY, key: "path:inbox/untracked.md" });
      expect([read.revision, read.artifact.revision]).toEqual([
        untracked?.revision,
        untracked?.revision,
      ]);
      yield* h.service.get({ projectId: FAMILY, key: note.key });
      yield* h.service.history({ projectId: FAMILY, key: note.key });

      expect(yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json"))).toBe(
        metaBefore,
      );
      expect(yield* h.gitText("family", ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("?? inbox/");
    }),
  ),
);

it.effect(
  "treats a site as one artifact, serves its files, exports a zip, and imports zipped sites",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const files = {
          "index.html": "<html><head><title>Trip Companion</title></head><body></body></html>",
          "app.js": "start()",
          "styles.css": "body{}",
          "stops.json": "[]",
        };
        const created = yield* h.service.create({
          projectId: FAMILY,
          path: "trips/florida/trip-companion",
          siteFiles: [
            ...Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })),
            {
              relativePath: "assets/map.png",
              content: Buffer.from(PNG).toString("base64"),
              encoding: "base64",
            },
          ],
          actor: PATRICK,
        });
        yield* h.create("trips/florida/packing.md", "# Packing");
        expect(created).toMatchObject({
          kind: "site",
          title: "Trip Companion",
          mimeType: "text/html",
          fileCount: 5,
          entryPath: "trips/florida/trip-companion/index.html",
        });

        const listed = yield* h.listAll();
        expect(h.paths(listed.items)).toEqual([
          "trips/florida/packing.md",
          "trips/florida/trip-companion",
        ]);

        const read = yield* h.service.get({ projectId: FAMILY, key: created.key });
        expect(read.content).toBe(files["index.html"]);
        expect(read.siteFiles?.map((file) => [file.relativePath, file.mimeType])).toEqual([
          ["app.js", "text/javascript"],
          ["assets/map.png", "image/png"],
          ["index.html", "text/html"],
          ["stops.json", "application/json"],
          ["styles.css", "text/css"],
        ]);
        expect((yield* h.service.listSiteFiles(FAMILY, created.key)).length).toBe(5);

        const entry = yield* h.service.resolveArtifactTarget({
          projectId: FAMILY,
          path: "trips/florida/trip-companion",
        });
        expect([
          entry.artifactPath,
          entry.filePath,
          entry.isSite,
          entry.isSiteRoot,
          entry.mimeType,
          entry.identity,
        ]).toEqual([
          "trips/florida/trip-companion",
          "trips/florida/trip-companion/index.html",
          true,
          true,
          "text/html",
          { artifactId: created.artifactId, grantVersion: 0 },
        ]);
        const asset = yield* h.service.resolveArtifactTarget({
          projectId: FAMILY,
          path: "trips/florida/trip-companion/assets/map.png",
        });
        expect([asset.artifactPath, asset.isSiteRoot, asset.mimeType, asset.source]).toEqual([
          "trips/florida/trip-companion",
          false,
          "image/png",
          {
            type: "working",
            absolutePath: h.onDisk("family", "trips/florida/trip-companion/assets/map.png"),
            sizeBytes: PNG.length,
          },
        ]);
        const bytes = yield* h.service.readArtifactFileBytes(
          FAMILY,
          "trips/florida/trip-companion/assets/map.png",
        );
        expect(Buffer.from(bytes).equals(Buffer.from(PNG))).toBe(true);
        expect(
          yield* codeOf(
            h.service.resolveArtifactTarget({
              projectId: FAMILY,
              path: "trips/florida/trip-companion/missing.js",
            }),
          ),
        ).toBe("not_found");
        expect(
          yield* codeOf(
            h.service.resolveArtifactTarget({ projectId: FAMILY, path: "../family/x" }),
          ),
        ).toBe("invalid_path");
        expect(
          yield* codeOf(
            h.service.get({ projectId: FAMILY, key: "path:trips/florida/trip-companion/app.js" }),
          ),
        ).toBe("invalid_path");

        const exported = yield* h.service.exportSiteZip(FAMILY, created.key);
        expect(exported.fileName).toBe("trip-companion.zip");
        const entries = yield* extractZipEntries(exported.bytes);
        expect(entries.map((item) => item.relativePath)).toEqual([
          "trip-companion/app.js",
          "trip-companion/assets/map.png",
          "trip-companion/index.html",
          "trip-companion/stops.json",
          "trip-companion/styles.css",
        ]);

        const imported = yield* h.service.create({
          projectId: FAMILY,
          path: "archive/trip-copy",
          siteZipBase64: Buffer.from(exported.bytes).toString("base64"),
          actor: LEE,
        });
        expect([imported.kind, imported.fileCount, imported.sizeBytes]).toEqual([
          "site",
          5,
          created.sizeBytes,
        ]);
        const copied = yield* h.service.readArtifactFileBytes(
          FAMILY,
          "archive/trip-copy/assets/map.png",
        );
        expect(Buffer.from(copied).equals(Buffer.from(PNG))).toBe(true);

        const slip = createZipBuffer([
          { relativePath: "index.html", bytes: new TextEncoder().encode("x") },
          { relativePath: "../escape.txt", bytes: new TextEncoder().encode("x") },
        ]);
        expect(
          yield* codeOf(
            h.service.create({
              projectId: FAMILY,
              path: "evil",
              siteZipBase64: Buffer.from(slip).toString("base64"),
              actor: PATRICK,
            }),
          ),
        ).toBe("zip_invalid");
        expect(yield* codeOf(h.site("no-entry", { "app.js": "x" }))).toBe("invalid_input");
        expect(yield* codeOf(h.site("bad-file", { "index.html": "x", "../up.js": "x" }))).toBe(
          "invalid_path",
        );
        expect(yield* codeOf(h.create("notes/index.html", "<p>x</p>"))).toBe("invalid_path");
        expect(yield* codeOf(h.create("trips/florida/trip-companion/extra.md", "x"))).toBe(
          "invalid_path",
        );
        expect(
          yield* codeOf(
            h.service.create({
              projectId: FAMILY,
              path: "x.md",
              content: "x",
              siteFiles: [],
              actor: PATRICK,
            }),
          ),
        ).toBe("invalid_input");
        expect(yield* h.fs.exists(h.onDisk("family", "notes"))).toBe(false);
      }),
    ),
);

it.effect(
  "keeps history, reads old revisions, refuses stale writes, and restores a file forward",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const v1 = yield* h.create("notes/plan.md", "# Plan\nv1");
        const v2 = yield* h.service.update({
          projectId: FAMILY,
          key: v1.key,
          content: "# Plan\nv2",
          expectedRevision: v1.revision,
          actor: LEE,
        });
        expect(v2.revision).not.toBe(v1.revision);
        expect(v2.key).toBe(v1.key);

        const stale = yield* h.service
          .update({
            projectId: FAMILY,
            key: v1.key,
            content: "# Plan\nlost",
            expectedRevision: v1.revision,
            actor: PATRICK,
          })
          .pipe(Effect.flip);
        expect([stale.code, stale.currentRevision, stale.currentContent]).toEqual([
          "revision_conflict",
          v2.revision,
          "# Plan\nv2",
        ]);

        const old = yield* h.service.get({
          projectId: FAMILY,
          key: v1.key,
          revision: v1.revision.slice(0, 8),
        });
        expect([old.content, old.revision]).toEqual(["# Plan\nv1", v1.revision]);
        expect((yield* h.service.get({ projectId: FAMILY, key: v1.key })).content).toBe(
          "# Plan\nv2",
        );
        expect(
          yield* codeOf(h.service.get({ projectId: FAMILY, key: v1.key, revision: "HEAD~1" })),
        ).toBe("invalid_input");

        const restored = yield* h.service.restore({
          projectId: FAMILY,
          key: v1.key,
          revision: v1.revision,
          actor: LEE,
        });
        expect(restored.key).toBe(v1.key);
        expect((yield* h.service.get({ projectId: FAMILY, key: v1.key })).content).toBe(
          "# Plan\nv1",
        );
        const history = yield* h.service.history({ projectId: FAMILY, key: v1.key });
        expect(history.map((entry) => entry.message)).toEqual([
          `Restore notes/plan.md from ${v1.revision.slice(0, 7)}`,
          "Update notes/plan.md",
          "Create notes/plan.md",
        ]);
        expect(
          (yield* h.service.get({ projectId: FAMILY, key: v1.key, revision: v2.revision })).content,
        ).toBe("# Plan\nv2");

        const retitled = yield* h.service.update({
          projectId: FAMILY,
          key: v1.key,
          title: "Florida plan",
          description: "Draft",
          actor: LEE,
        });
        expect([retitled.title, retitled.description]).toEqual(["Florida plan", "Draft"]);
        const cleared = yield* h.service.update({
          projectId: FAMILY,
          key: v1.key,
          title: null,
          description: null,
          actor: LEE,
        });
        expect([cleared.title, cleared.description]).toEqual(["Plan", null]);
        expect(
          yield* codeOf(
            h.service.update({
              projectId: FAMILY,
              key: v1.key,
              siteFiles: [{ relativePath: "index.html", content: "x" }],
              actor: LEE,
            }),
          ),
        ).toBe("invalid_input");

        const gone = yield* h.create("notes/gone.md", "# Gone");
        yield* h.service.delete({ projectId: FAMILY, key: gone.key, actor: LEE });
        const undeleted = yield* h.service.restore({
          projectId: FAMILY,
          key: "path:notes/gone.md",
          revision: gone.revision,
          actor: LEE,
        });
        expect([undeleted.path, undeleted.artifactId, undeleted.title]).toEqual([
          "notes/gone.md",
          null,
          "Gone",
        ]);
        expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: gone.key }))).toBe(
          "not_found",
        );
      }),
    ),
);

it.effect("restores a whole site forward, dropping files the old version did not have", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const v1 = yield* h.site("trip", { "index.html": "<title>One</title>", "a.js": "a" });
      yield* h.service.update({
        projectId: FAMILY,
        key: v1.key,
        siteFiles: [
          { relativePath: "index.html", content: "<title>Two</title>" },
          { relativePath: "b.js", content: "b" },
        ],
        actor: LEE,
      });
      expect(
        (yield* h.service.listSiteFiles(FAMILY, v1.key)).map((file) => file.relativePath),
      ).toEqual(["b.js", "index.html"]);
      const old = yield* h.service.get({ projectId: FAMILY, key: v1.key, revision: v1.revision });
      expect(old.siteFiles?.map((file) => file.relativePath)).toEqual(["a.js", "index.html"]);

      const restored = yield* h.service.restore({
        projectId: FAMILY,
        key: v1.key,
        revision: v1.revision,
        actor: LEE,
      });
      expect([restored.title, restored.fileCount]).toEqual(["One", 2]);
      expect(
        (yield* h.service.listSiteFiles(FAMILY, v1.key)).map((file) => file.relativePath),
      ).toEqual(["a.js", "index.html"]);
      expect((yield* h.service.history({ projectId: FAMILY, key: v1.key })).length).toBe(3);
    }),
  ),
);

it.effect("refuses to restore a deleted artifact over whatever now holds its path", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const report = yield* h.create("report.md", "# Report");
      yield* h.service.delete({ projectId: FAMILY, key: report.key, actor: LEE });
      const notes = yield* h.create("report.md/notes.md", "# Notes");
      const trip = yield* h.site("trip", { "index.html": "<title>Trip</title>" });
      yield* h.service.delete({ projectId: FAMILY, key: trip.key, actor: LEE });
      const day1 = yield* h.create("trip/day1.md", "# Day 1");
      const plan = yield* h.create("plans/day2.md", "# Day 2");
      yield* h.service.delete({ projectId: FAMILY, key: plan.key, actor: LEE });
      yield* h.fs.remove(h.onDisk("family", "plans"), { recursive: true });
      yield* h.writeOutOfBand("plans", "a plain file");
      const headBefore = yield* h.gitText("family", ["rev-parse", "HEAD"]);

      for (const [key, revision] of [
        ["path:report.md", report.revision],
        ["path:trip", trip.revision],
        ["path:plans/day2.md", plan.revision],
      ] as const) {
        expect(
          yield* codeOf(h.service.restore({ projectId: FAMILY, key, revision, actor: LEE })),
        ).toBe("already_exists");
      }

      expect((yield* h.service.get({ projectId: FAMILY, key: notes.key })).content).toBe("# Notes");
      expect((yield* h.service.get({ projectId: FAMILY, key: day1.key })).content).toBe("# Day 1");
      expect(yield* h.fs.readFileString(h.onDisk("family", "plans"))).toBe("a plain file");
      expect(h.paths((yield* h.listAll()).items)).toEqual([
        "plans",
        "report.md/notes.md",
        "trip/day1.md",
      ]);
      expect(yield* h.gitText("family", ["rev-parse", "HEAD"])).toBe(headBefore);
    }),
  ),
);

it.effect("commits edits made outside T3 before restoring over them, and never a symlink", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const messages = (key: string) =>
        h.service
          .history({ projectId: FAMILY, key })
          .pipe(Effect.map((entries) => entries.map((entry) => entry.message)));

      const doc = yield* h.create("doc.md", "# Doc\nv1");
      yield* h.writeOutOfBand("doc.md", "# Doc\nedited outside");
      const restoredDoc = yield* h.service.restore({
        projectId: FAMILY,
        key: doc.key,
        revision: doc.revision,
        actor: LEE,
      });
      expect((yield* h.service.get({ projectId: FAMILY, key: doc.key })).content).toBe("# Doc\nv1");
      expect(yield* messages(doc.key)).toEqual([
        `Restore doc.md from ${doc.revision.slice(0, 7)}`,
        "Snapshot uncommitted edits to doc.md before restore",
        "Create doc.md",
      ]);
      const docHistory = yield* h.service.history({ projectId: FAMILY, key: doc.key });
      expect(docHistory[0]?.sha).toBe(restoredDoc.revision);
      const docSnapshot = docHistory[1]?.sha ?? "";
      expect(
        (yield* h.service.get({ projectId: FAMILY, key: doc.key, revision: docSnapshot })).content,
      ).toBe("# Doc\nedited outside");

      const trip = yield* h.site("trip", { "index.html": "<title>One</title>" });
      yield* h.writeOutOfBand("trip/index.html", "<title>Edited</title>");
      yield* h.writeOutOfBand("trip/extra.js", "console.log('extra')");
      yield* h.fs.symlink("../doc.md", h.onDisk("family", "trip/leak.md"));
      yield* h.service.restore({
        projectId: FAMILY,
        key: trip.key,
        revision: trip.revision,
        actor: LEE,
      });
      expect(yield* h.fs.readDirectory(h.onDisk("family", "trip"))).toEqual(["index.html"]);
      expect(yield* h.fs.readFileString(h.onDisk("family", "trip/index.html"))).toBe(
        "<title>One</title>",
      );
      expect(yield* messages(trip.key)).toEqual([
        `Restore trip from ${trip.revision.slice(0, 7)}`,
        "Snapshot uncommitted edits to trip before restore",
        "Create trip",
      ]);
      const tripSnapshot =
        (yield* h.service.history({ projectId: FAMILY, key: trip.key }))[1]?.sha ?? "";
      const atSnapshot = (relativePath: string) =>
        h.service
          .readSiteFile({ projectId: FAMILY, key: trip.key, relativePath, revision: tripSnapshot })
          .pipe(Effect.map((file) => file.content));
      expect(yield* atSnapshot("index.html")).toBe("<title>Edited</title>");
      expect(yield* atSnapshot("extra.js")).toBe("console.log('extra')");
      expect(
        yield* h.gitText("family", ["ls-tree", "-r", "--name-only", tripSnapshot, "--", "trip"]),
      ).toBe("trip/extra.js\ntrip/index.html");
      expect(yield* h.gitText("family", ["log", "--format=%H", "--", "trip/leak.md"])).toBe("");

      const clean = yield* h.create("clean.md", "# Clean");
      yield* h.service.restore({
        projectId: FAMILY,
        key: clean.key,
        revision: clean.revision,
        actor: LEE,
      });
      expect(yield* messages(clean.key)).toEqual(["Create clean.md"]);
      yield* h.service.update({ projectId: FAMILY, key: clean.key, content: "v2", actor: LEE });
      yield* h.service.restore({
        projectId: FAMILY,
        key: clean.key,
        revision: clean.revision,
        actor: LEE,
      });
      expect(yield* messages(clean.key)).toEqual([
        `Restore clean.md from ${clean.revision.slice(0, 7)}`,
        "Update clean.md",
        "Create clean.md",
      ]);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");
    }),
  ),
);

it.effect(
  "pages through every artifact, and filters by title, path, description, kind, and folder",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const made = yield* Effect.forEach(
          [
            ["a/one.md", "# Alpha Notes"],
            ["a/two.md", "# Beta"],
            ["b/three.json", "{}"],
            ["b/four.txt", "plain"],
            ["c/five.md", "# Gamma"],
            ["c/six.html", "<title>Delta Page</title>"],
            ["seven.md", "# Epsilon"],
          ] as const,
          ([file, text]) => h.create(file, text),
        );
        yield* h.service.update({
          projectId: FAMILY,
          key: made[3]!.key,
          description: "Grocery LIST for the week",
          actor: LEE,
        });

        const pages: Array<ReadonlyArray<string>> = [];
        let cursor: string | undefined;
        for (let page = 0; page < 10; page += 1) {
          const result = yield* h.service.list({
            projectId: FAMILY,
            limit: 3,
            ...(cursor === undefined ? {} : { cursor }),
          });
          expect(result.totalCount).toBe(7);
          pages.push(h.paths(result.items));
          if (result.nextCursor === null) break;
          cursor = result.nextCursor;
        }
        expect(pages).toEqual([
          ["a/one.md", "a/two.md", "b/four.txt"],
          ["b/three.json", "c/five.md", "c/six.html"],
          ["seven.md"],
        ]);
        expect(yield* codeOf(h.service.list({ projectId: FAMILY, cursor: "not-a-cursor!" }))).toBe(
          "invalid_input",
        );

        const query = (text: string) =>
          h.service
            .list({ projectId: FAMILY, query: text })
            .pipe(Effect.map((result) => h.paths(result.items)));
        expect(yield* query("alpha")).toEqual(["a/one.md"]);
        expect(yield* query("DELTA page")).toEqual(["c/six.html"]);
        expect(yield* query("grocery list")).toEqual(["b/four.txt"]);
        expect(yield* query("c/")).toEqual(["c/five.md", "c/six.html"]);
        expect(
          h.paths((yield* h.service.list({ projectId: FAMILY, kind: "markdown" })).items),
        ).toEqual(["a/one.md", "a/two.md", "c/five.md", "seven.md"]);
        expect(h.paths((yield* h.service.list({ projectId: FAMILY, folder: "b" })).items)).toEqual([
          "b/four.txt",
          "b/three.json",
        ]);
      }),
    ),
);

it.effect("moves a file, a site, and a folder, and every artifact keeps its id", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const packing = yield* h.create("trips/florida/packing.md", "# Packing");
      const day1 = yield* h.create("trips/florida/notes/day1.md", "# Day 1");
      const companion = yield* h.site("trips/florida/trip-companion", {
        "index.html": "<title>Companion</title>",
        "app.js": "x",
      });
      yield* h.writeOutOfBand("trips/florida/notes/scratch.md", "untracked");
      const pathOf = (key: string) =>
        h.service
          .get({ projectId: FAMILY, key, includeContent: false })
          .pipe(Effect.map((read) => read.artifact.path));

      const moved = yield* h.service.move({
        projectId: FAMILY,
        key: "path:trips/florida",
        toPath: "archive/florida-2026",
        actor: LEE,
      });
      expect([moved.fromPath, moved.toPath]).toEqual(["trips/florida", "archive/florida-2026"]);
      expect(moved.moved.map((item) => [item.artifactId, item.toPath])).toEqual([
        [day1.artifactId, "archive/florida-2026/notes/day1.md"],
        [packing.artifactId, "archive/florida-2026/packing.md"],
        [companion.artifactId, "archive/florida-2026/trip-companion"],
      ]);
      expect((yield* h.listAll()).items.map((item) => [item.key, item.path])).toEqual([
        [day1.key, "archive/florida-2026/notes/day1.md"],
        ["path:archive/florida-2026/notes/scratch.md", "archive/florida-2026/notes/scratch.md"],
        [packing.key, "archive/florida-2026/packing.md"],
        [companion.key, "archive/florida-2026/trip-companion"],
      ]);
      expect(yield* h.fs.exists(h.onDisk("family", "trips/florida"))).toBe(false);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe(
        "?? archive/florida-2026/notes/scratch.md",
      );
      expect(
        yield* h.gitText("family", [
          "log",
          "-1",
          "--format=%(trailers:key=T3-Artifact-Id,valueonly,separator=%x2C)",
        ]),
      ).toBe([day1.artifactId, packing.artifactId, companion.artifactId].toSorted().join(","));

      const file = yield* h.service.move({
        projectId: FAMILY,
        key: packing.key,
        toPath: "packing.md",
        actor: LEE,
      });
      expect(file.moved).toEqual([
        {
          artifactId: packing.artifactId,
          fromPath: "archive/florida-2026/packing.md",
          toPath: "packing.md",
        },
      ]);
      yield* h.service.move({
        projectId: FAMILY,
        key: companion.key,
        toPath: "sites/companion",
        actor: LEE,
      });
      const read = yield* h.service.get({ projectId: FAMILY, key: companion.key });
      expect([read.artifact.path, read.artifact.kind, read.artifact.title]).toEqual([
        "sites/companion",
        "site",
        "Companion",
      ]);
      expect([yield* pathOf(day1.key), yield* pathOf(packing.key)]).toEqual([
        "archive/florida-2026/notes/day1.md",
        "packing.md",
      ]);

      expect(
        yield* codeOf(
          h.service.move({
            projectId: FAMILY,
            key: "path:archive",
            toPath: "archive/inner",
            actor: LEE,
          }),
        ),
      ).toBe("invalid_path");
      expect(
        yield* codeOf(
          h.service.move({
            projectId: FAMILY,
            key: packing.key,
            toPath: "sites/companion",
            actor: LEE,
          }),
        ),
      ).toBe("already_exists");
      expect(
        yield* codeOf(
          h.service.move({
            projectId: FAMILY,
            key: packing.key,
            toPath: "sites/companion/inner.md",
            actor: LEE,
          }),
        ),
      ).toBe("invalid_path");
      expect(
        yield* codeOf(
          h.service.move({ projectId: FAMILY, key: "path:nowhere", toPath: "x", actor: LEE }),
        ),
      ).toBe("not_found");
    }),
  ),
);

it.effect("never retargets an artifact id when a moved artifact's old path is reused", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const original = yield* h.create("trips/florida.md", "# Original");
      yield* h.service.move({
        projectId: FAMILY,
        key: original.key,
        toPath: "archive/florida.md",
        actor: LEE,
      });
      const replacement = yield* h.create("trips/florida.md", "# Replacement");
      expect(replacement.artifactId).not.toBe(original.artifactId);

      const moved = yield* h.service.get({ projectId: FAMILY, key: original.key });
      expect([moved.artifact.path, moved.artifact.title, moved.content]).toEqual([
        "archive/florida.md",
        "Original",
        "# Original",
      ]);
      expect((yield* h.service.get({ projectId: FAMILY, key: replacement.key })).content).toBe(
        "# Replacement",
      );
      expect(
        (yield* h.service.get({ projectId: FAMILY, key: "path:trips/florida.md" })).artifact
          .artifactId,
      ).toBe(replacement.artifactId);
    }),
  ),
);

it.effect("never resolves a deleted artifact's id to a new file at its path", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const original = yield* h.create("trips/florida.md", "# Original");
      const deleted = yield* h.service.delete({ projectId: FAMILY, key: original.key, actor: LEE });
      expect(deleted).toEqual({ deletedPath: "trips/florida.md", artifactId: original.artifactId });
      expect(
        (yield* h.service.history({ projectId: FAMILY, key: "path:trips/florida.md" }))[0]?.message,
      ).toBe("Delete trips/florida.md");

      const replacement = yield* h.create("trips/florida.md", "# Replacement");
      expect(replacement.artifactId).not.toBe(original.artifactId);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: original.key }))).toBe(
        "not_found",
      );
      expect(yield* codeOf(h.service.history({ projectId: FAMILY, key: original.key }))).toBe(
        "not_found",
      );
    }),
  ),
);

it.effect("forgets an artifact lost out of band, and leaves the moved file untracked", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const florida = yield* h.create("trips/florida.md", "# Florida");
      yield* h.fs.makeDirectory(h.onDisk("family", "elsewhere"));
      yield* h.fs.rename(
        h.onDisk("family", "trips/florida.md"),
        h.onDisk("family", "elsewhere/florida.md"),
      );
      const stray = (yield* h.listAll()).items.find((item) => item.path === "elsewhere/florida.md");
      expect([stray?.key, stray?.artifactId]).toEqual(["path:elsewhere/florida.md", null]);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: florida.key }))).toBe(
        "not_found",
      );
    }),
  ),
);

it.effect("tracks an out-of-band file with a fresh id the first time it is updated", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.create("seed.md", "# Seed");
      yield* h.writeOutOfBand("inbox/note.md", "# Inbox note");
      const tracked = yield* h.service.update({
        projectId: FAMILY,
        key: "path:inbox/note.md",
        title: "Inbox",
        actor: { ...PATRICK, threadId: T1 },
      });
      assert(tracked.artifactId !== null);
      expect([tracked.key, tracked.createdByThreadId]).toEqual([tracked.artifactId, T1]);
      expect(tracked.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(
        (yield* h.service.history({ projectId: FAMILY, key: tracked.key })).map(
          (entry) => entry.message,
        ),
      ).toEqual(["Update inbox/note.md"]);
      const meta = JSON.parse(
        yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json")),
      );
      expect(meta.artifacts[tracked.artifactId]).toMatchObject({
        path: "inbox/note.md",
        createdByThreadId: T1,
      });
    }),
  ),
);

const shasOf = (service: ArtifactService.ArtifactService["Service"], key: string) =>
  service
    .history({ projectId: FAMILY, key })
    .pipe(Effect.map((entries) => entries.map((entry) => entry.sha)));

it.effect("keeps a file's history, old reads, and restores after T3 moves it", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const r1 = yield* h.create("notes/source.md", "# Original");
      const r2 = yield* h.service.update({
        projectId: FAMILY,
        key: r1.key,
        content: "# Edited",
        actor: LEE,
      });
      yield* h.service.move({
        projectId: FAMILY,
        key: r1.key,
        toPath: "archive/renamed.md",
        actor: LEE,
      });
      const r3 = (yield* h.service.get({ projectId: FAMILY, key: r1.key, includeContent: false }))
        .artifact.revision;
      expect(yield* shasOf(h.service, r1.key)).toEqual([r3, r2.revision, r1.revision]);

      const old = yield* h.service.get({ projectId: FAMILY, key: r1.key, revision: r1.revision });
      expect([old.content, old.revision, old.artifact.path]).toEqual([
        "# Original",
        r1.revision,
        "archive/renamed.md",
      ]);
      expect(
        (yield* h.service.get({
          projectId: FAMILY,
          key: "path:archive/renamed.md",
          revision: r2.revision,
        })).content,
      ).toBe("# Edited");

      const r4 = yield* h.service.restore({
        projectId: FAMILY,
        key: r1.key,
        revision: r1.revision,
        actor: LEE,
      });
      expect([r4.key, r4.path]).toEqual([r1.key, "archive/renamed.md"]);
      expect((yield* h.service.get({ projectId: FAMILY, key: r1.key })).content).toBe("# Original");
      expect(yield* shasOf(h.service, r1.key)).toEqual([r4.revision, r3, r2.revision, r1.revision]);
      expect(yield* h.fs.exists(h.onDisk("family", "notes/source.md"))).toBe(false);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");
    }),
  ),
);

it.effect("keeps a site's history, old reads, and restores after T3 moves it", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const v1 = yield* h.site("sites/original", {
        "index.html": "<title>One</title>",
        "a.js": "a",
      });
      const v2 = yield* h.service.update({
        projectId: FAMILY,
        key: v1.key,
        siteFiles: [
          { relativePath: "index.html", content: "<title>Two</title>" },
          { relativePath: "b.js", content: "b" },
        ],
        actor: LEE,
      });
      yield* h.service.move({
        projectId: FAMILY,
        key: v1.key,
        toPath: "sites/archive",
        actor: LEE,
      });
      const shas = yield* shasOf(h.service, v1.key);
      expect(shas.slice(1)).toEqual([v2.revision, v1.revision]);

      const old = yield* h.service.get({ projectId: FAMILY, key: v1.key, revision: v1.revision });
      expect([old.content, old.siteFiles?.map((file) => file.relativePath)]).toEqual([
        "<title>One</title>",
        ["a.js", "index.html"],
      ]);
      const restored = yield* h.service.restore({
        projectId: FAMILY,
        key: v1.key,
        revision: v1.revision,
        actor: LEE,
      });
      expect([restored.path, restored.title, restored.fileCount]).toEqual([
        "sites/archive",
        "One",
        2,
      ]);
      expect(
        (yield* h.service.listSiteFiles(FAMILY, v1.key)).map((file) => file.relativePath),
      ).toEqual(["a.js", "index.html"]);
      expect(yield* shasOf(h.service, v1.key)).toEqual([restored.revision, ...shas]);
      expect(yield* h.fs.exists(h.onDisk("family", "sites/original"))).toBe(false);
    }),
  ),
);

it.effect("keeps a descendant's history, old reads, and restores after its folder moves", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const day1 = yield* h.create("trips/florida/notes/day1.md", "# Day 1");
      const edited = yield* h.service.update({
        projectId: FAMILY,
        key: day1.key,
        content: "# Day 1, edited",
        actor: LEE,
      });
      yield* h.service.move({
        projectId: FAMILY,
        key: "path:trips/florida",
        toPath: "archive/florida",
        actor: LEE,
      });
      const shas = yield* shasOf(h.service, day1.key);
      expect(shas.length).toBe(3);
      expect(shas.slice(1)).toEqual([edited.revision, day1.revision]);
      expect(
        (yield* h.service.get({ projectId: FAMILY, key: day1.key, revision: day1.revision }))
          .content,
      ).toBe("# Day 1");
      const restored = yield* h.service.restore({
        projectId: FAMILY,
        key: day1.key,
        revision: day1.revision,
        actor: LEE,
      });
      expect(restored.path).toBe("archive/florida/notes/day1.md");
      expect((yield* h.service.get({ projectId: FAMILY, key: day1.key })).content).toBe("# Day 1");
      expect((yield* shasOf(h.service, day1.key)).length).toBe(4);
    }),
  ),
);

it.effect("never hands a deleted artifact's history to a new artifact at its path", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const a1 = yield* h.create("notes/reused.md", "# A1");
      const a2 = yield* h.service.update({
        projectId: FAMILY,
        key: a1.key,
        content: "# A2",
        actor: LEE,
      });
      yield* h.service.delete({ projectId: FAMILY, key: a1.key, actor: LEE });
      const b = yield* h.create("notes/reused.md", "# B");

      for (const key of [b.key, "path:notes/reused.md"]) {
        expect({ key, shas: yield* shasOf(h.service, key) }).toEqual({ key, shas: [b.revision] });
      }
      for (const revision of [a1.revision, a2.revision]) {
        expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: b.key, revision }))).toBe(
          "not_found",
        );
        expect(
          yield* codeOf(h.service.restore({ projectId: FAMILY, key: b.key, revision, actor: LEE })),
        ).toBe("not_found");
      }
      expect((yield* h.service.get({ projectId: FAMILY, key: b.key })).content).toBe("# B");
      expect(
        (yield* h.service
          .restore({
            projectId: FAMILY,
            key: "path:notes/gone-now.md",
            revision: a2.revision,
            actor: LEE,
          })
          .pipe(Effect.flip)).code,
      ).toBe("not_found");
    }),
  ),
);

it.effect("a title or description edit advances the revision, so a stale one conflicts", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const r1 = yield* h.create("metadata.md", "unchanged");
      const r2 = yield* h.service.update({
        projectId: FAMILY,
        key: r1.key,
        title: "First editor",
        expectedRevision: r1.revision,
        actor: LEE,
      });
      expect(r2.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(r2.revision).not.toBe(r1.revision);
      const stale = yield* h.service
        .update({
          projectId: FAMILY,
          key: r1.key,
          title: "Stale editor",
          expectedRevision: r1.revision,
          actor: PATRICK,
        })
        .pipe(Effect.flip);
      expect([stale.code, stale.currentRevision, stale.currentContent]).toEqual([
        "revision_conflict",
        r2.revision,
        "unchanged",
      ]);
      const r3 = yield* h.service.update({
        projectId: FAMILY,
        key: r1.key,
        description: "Second editor",
        expectedRevision: r2.revision,
        actor: PATRICK,
      });
      expect(
        yield* codeOf(
          h.service.update({
            projectId: FAMILY,
            key: r1.key,
            description: "Stale again",
            expectedRevision: r2.revision,
            actor: LEE,
          }),
        ),
      ).toBe("revision_conflict");
      const read = yield* h.service.get({ projectId: FAMILY, key: r1.key });
      expect([read.artifact.title, read.artifact.description, read.revision]).toEqual([
        "First editor",
        "Second editor",
        r3.revision,
      ]);
      expect(yield* shasOf(h.service, r1.key)).toEqual([r3.revision, r2.revision, r1.revision]);
    }),
  ),
);

it.effect("an edit made outside T3 changes the revision to a digest that guards updates", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const r1 = yield* h.create("oob-edit.md", "original");
      yield* h.writeOutOfBand("oob-edit.md", "outside edit");
      const read = yield* h.service.get({ projectId: FAMILY, key: r1.key });
      expect(read.revision).toMatch(/^dirty:[0-9a-f]{16}$/);
      expect([read.artifact.revision, read.content]).toEqual([read.revision, "outside edit"]);
      expect((yield* h.listAll()).items[0]?.revision).toBe(read.revision);

      const stale = yield* h.service
        .update({
          projectId: FAMILY,
          key: r1.key,
          content: "stale overwrite",
          expectedRevision: r1.revision,
          actor: PATRICK,
        })
        .pipe(Effect.flip);
      expect([stale.code, stale.currentRevision, stale.currentContent]).toEqual([
        "revision_conflict",
        read.revision,
        "outside edit",
      ]);
      expect(yield* h.fs.readFileString(h.onDisk("family", "oob-edit.md"))).toBe("outside edit");

      yield* h.writeOutOfBand("oob-edit.md", "outside edit");
      expect((yield* h.service.get({ projectId: FAMILY, key: r1.key })).revision).toBe(
        read.revision,
      );
      for (const attempt of [
        h.service.get({ projectId: FAMILY, key: r1.key, revision: read.revision }),
        h.service.restore({ projectId: FAMILY, key: r1.key, revision: read.revision, actor: LEE }),
      ]) {
        expect(yield* codeOf<unknown>(attempt)).toBe("invalid_input");
      }

      const saved = yield* h.service.update({
        projectId: FAMILY,
        key: r1.key,
        content: "outside edit, merged",
        expectedRevision: read.revision,
        actor: PATRICK,
      });
      expect(saved.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");
      yield* h.writeOutOfBand("oob-edit.md", "briefly different");
      yield* h.writeOutOfBand("oob-edit.md", "outside edit, merged");
      expect((yield* h.service.get({ projectId: FAMILY, key: r1.key })).revision).toBe(
        saved.revision,
      );

      yield* h.writeOutOfBand("never-committed.md", "same bytes");
      const untracked = yield* h.service.get({ projectId: FAMILY, key: "path:never-committed.md" });
      expect(untracked.revision).toMatch(/^dirty:[0-9a-f]{16}$/);
      expect(
        yield* codeOf(
          h.service.update({
            projectId: FAMILY,
            key: "path:never-committed.md",
            content: "x",
            expectedRevision: saved.revision,
            actor: LEE,
          }),
        ),
      ).toBe("revision_conflict");
    }),
  ),
);

it.effect("a file added, changed, or removed inside a site outside T3 makes the site dirty", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const site = yield* h.site("sites/trip", { "index.html": "<title>T</title>", "a.js": "a" });
      const revisionOf = h.service
        .get({ projectId: FAMILY, key: site.key, includeContent: false })
        .pipe(Effect.map((read) => read.artifact.revision));
      const rewrite = (expectedRevision: string) =>
        h.service.update({
          projectId: FAMILY,
          key: site.key,
          siteFiles: [{ relativePath: "index.html", content: "<title>Rewritten</title>" }],
          expectedRevision,
          actor: LEE,
        });

      yield* h.writeOutOfBand("sites/trip/extra.js", "x");
      const added = yield* revisionOf;
      expect(added).toMatch(/^dirty:[0-9a-f]{16}$/);
      const conflict = yield* rewrite(site.revision).pipe(Effect.flip);
      expect([conflict.code, conflict.currentRevision, conflict.currentContent]).toEqual([
        "revision_conflict",
        added,
        "<title>T</title>",
      ]);

      yield* h.fs.remove(h.onDisk("family", "sites/trip/a.js"));
      const removed = yield* revisionOf;
      expect(removed).toMatch(/^dirty:[0-9a-f]{16}$/);
      expect(removed).not.toBe(added);
      expect(yield* codeOf(rewrite(added))).toBe("revision_conflict");

      const saved = yield* rewrite(removed);
      expect(saved.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");

      yield* h.writeOutOfBand("sites/trip/index.html", "<title>Edited by hand</title>");
      expect(yield* revisionOf).toMatch(/^dirty:/);
      expect(yield* codeOf(rewrite(saved.revision))).toBe("revision_conflict");
    }),
  ),
);

it.effect(
  "every thread in a project shares one library, and another project reaches none of it",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const threadA = { kind: "agent", label: "Patrick", threadId: T1 } as const;
        const threadB = { kind: "agent", label: "Patrick", threadId: T2 } as const;
        const made = yield* h.service.create({
          projectId: FAMILY,
          path: "plans/shared.md",
          content: "# Shared",
          actor: threadA,
        });
        assert(made.artifactId !== null);
        expect(made.createdByThreadId).toBe(T1);

        const seen = (yield* h.listAll()).items.find((item) => item.key === made.key);
        expect([seen?.path, seen?.createdByThreadId]).toEqual(["plans/shared.md", T1]);
        expect((yield* h.service.get({ projectId: FAMILY, key: made.key })).content).toBe(
          "# Shared",
        );
        const byB = yield* h.service.update({
          projectId: FAMILY,
          key: made.key,
          content: "# Shared, edited by thread two",
          expectedRevision: made.revision,
          actor: threadB,
        });
        expect([byB.key, byB.createdByThreadId]).toEqual([made.key, T1]);
        expect(yield* h.gitText("family", ["log", "-1", "--format=%(trailers)"])).toBe(
          [
            "T3-Actor: agent:Patrick",
            `T3-Thread: ${T2}`,
            `T3-Artifact-Id: ${made.artifactId}`,
          ].join("\n"),
        );
        expect(yield* shasOf(h.service, made.key)).toEqual([byB.revision, made.revision]);

        const workshop = yield* h.service.create({
          projectId: WORKSHOP,
          path: "plans/shared.md",
          content: "# Workshop",
          actor: LEE,
        });
        expect((yield* h.listAll(WORKSHOP)).items.map((item) => item.key)).toEqual([workshop.key]);
        expect(
          (yield* h.service.get({ projectId: WORKSHOP, key: "path:plans/shared.md" })).content,
        ).toBe("# Workshop");
        for (const [name, attempt] of [
          ["get", h.service.get({ projectId: WORKSHOP, key: made.key })],
          ["history", h.service.history({ projectId: WORKSHOP, key: made.key })],
          [
            "update",
            h.service.update({ projectId: WORKSHOP, key: made.key, content: "x", actor: LEE }),
          ],
          [
            "move",
            h.service.move({ projectId: WORKSHOP, key: made.key, toPath: "stolen.md", actor: LEE }),
          ],
          ["delete", h.service.delete({ projectId: WORKSHOP, key: made.key, actor: LEE })],
          [
            "restore",
            h.service.restore({
              projectId: WORKSHOP,
              key: made.key,
              revision: made.revision,
              actor: LEE,
            }),
          ],
          [
            "target",
            h.service.resolveArtifactTarget({
              projectId: WORKSHOP,
              path: "plans/shared.md",
              artifactId: made.artifactId,
            }),
          ],
        ] as const) {
          expect({ name, code: yield* codeOf<unknown>(attempt) }).toEqual({
            name,
            code: "not_found",
          });
        }
        expect(yield* h.fs.readFileString(h.onDisk("family", "plans/shared.md"))).toBe(
          "# Shared, edited by thread two",
        );
        expect(yield* h.fs.exists(h.onDisk("workshop", "stolen.md"))).toBe(false);
      }),
    ),
);

it.effect(
  "promotes thread attachments and html_render pages, and refuses another thread's attachment",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const photoId = createAttachmentId(T1, "png");
        const pageId = createAttachmentId(T1, "html");
        const foreignId = createAttachmentId(T2, "png");
        assert(photoId !== null && pageId !== null && foreignId !== null);
        yield* h.fs.writeFile(h.path.join(h.config.attachmentsDir, `${photoId}.png`), PNG);
        yield* h.fs.writeFileString(
          h.path.join(h.config.attachmentsDir, `${pageId}.html`),
          "<title>Rendered Trip</title><p>hi</p>",
        );
        yield* h.fs.writeFile(h.path.join(h.config.attachmentsDir, `${foreignId}.png`), PNG);

        const photo = yield* h.service.promoteAttachment({
          projectId: FAMILY,
          threadId: T1,
          attachmentId: photoId,
          title: "Beach photo",
          actor: PATRICK,
        });
        expect([photo.path, photo.kind, photo.title, photo.createdByThreadId]).toEqual([
          "beach-photo.png",
          "image",
          "Beach photo",
          T1,
        ]);
        expect(
          Buffer.from(yield* h.service.readArtifactFileBytes(FAMILY, photo.path)).equals(
            Buffer.from(PNG),
          ),
        ).toBe(true);
        expect((yield* h.service.history({ projectId: FAMILY, key: photo.key }))[0]?.message).toBe(
          `Promote attachment ${photoId} to beach-photo.png`,
        );
        const second = yield* h.service.promoteAttachment({
          projectId: FAMILY,
          threadId: T1,
          attachmentId: photoId,
          title: "Beach photo",
          actor: PATRICK,
        });
        expect(second.path).toBe("beach-photo-2.png");

        const page = yield* h.service.promoteAttachment({
          projectId: FAMILY,
          threadId: T1,
          attachmentId: pageId,
          targetPath: "renders/trip.html",
          description: "From html_render",
          actor: PATRICK,
        });
        expect([page.path, page.kind, page.title, page.description]).toEqual([
          "renders/trip.html",
          "html",
          "Rendered Trip",
          "From html_render",
        ]);
        expect((yield* h.service.get({ projectId: FAMILY, key: page.key })).content).toBe(
          "<title>Rendered Trip</title><p>hi</p>",
        );
        expect(
          yield* codeOf(
            h.service.promoteAttachment({
              projectId: FAMILY,
              threadId: T1,
              attachmentId: pageId,
              targetPath: "renders/trip.html",
              actor: PATRICK,
            }),
          ),
        ).toBe("already_exists");

        expect(
          yield* codeOf(
            h.service.promoteAttachment({
              projectId: FAMILY,
              threadId: T1,
              attachmentId: foreignId,
              actor: PATRICK,
            }),
          ),
        ).toBe("attachment_invalid");
        expect(
          yield* codeOf(
            h.service.promoteAttachment({
              projectId: FAMILY,
              threadId: T1,
              attachmentId: "../../etc/passwd",
              actor: PATRICK,
            }),
          ),
        ).toBe("attachment_invalid");
        const missing = createAttachmentId(T1, "png");
        assert(missing !== null);
        expect(
          yield* codeOf(
            h.service.promoteAttachment({
              projectId: FAMILY,
              threadId: T1,
              attachmentId: missing,
              actor: PATRICK,
            }),
          ),
        ).toBe("not_found");
        expect(h.paths((yield* h.listAll()).items)).toEqual([
          "beach-photo-2.png",
          "beach-photo.png",
          "renders/trip.html",
        ]);
        expect(yield* h.fs.exists(h.path.join(h.config.attachmentsDir, `${photoId}.png`))).toBe(
          true,
        );
      }),
    ),
);

it.effect(
  "publishes a changed event for each mutation and a present event on request, per project",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const collecting = yield* h.service
          .subscribe(FAMILY)
          .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const everything = yield* h.service
          .subscribe()
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        yield* h.service.create({ projectId: WORK, path: "w.md", content: "w", actor: LEE });
        const note = yield* h.create("note.md", "# Note");
        const presented = yield* h.service.presentArtifact({
          projectId: FAMILY,
          threadId: T1,
          key: note.key,
          presentedBy: PATRICK,
        });
        expect(presented).toMatchObject({
          type: "present",
          artifactKey: note.key,
          path: "note.md",
          title: "Note",
          kind: "markdown",
          presentedBy: PATRICK,
        });
        yield* h.service.delete({ projectId: FAMILY, key: note.key, actor: LEE });

        const events = yield* Fiber.join(collecting);
        expect(
          events.map((event) =>
            event.type === "changed" ? `changed:${event.reason}` : event.type,
          ),
        ).toEqual(["changed:created", "present", "changed:deleted"]);
        assert(events.every((event) => event.type !== "ready" && event.projectId === FAMILY));
        expect(events[0]).toMatchObject({ artifactKey: note.key, path: "note.md" });
        expect(
          (yield* Fiber.join(everything)).map((event) =>
            event.type === "ready" ? null : event.projectId,
          ),
        ).toEqual([WORK, FAMILY]);
      }),
    ),
);

it.effect("opens with a ready event only when asked, once the stream is listening", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const listening = yield* Deferred.make<void>();
      // Not started eagerly: only `ready` says the subscription is in place.
      const asked = yield* h.service.subscribe(FAMILY, { includeReady: true }).pipe(
        Stream.tap((event) =>
          event.type === "ready" ? Deferred.succeed(listening, undefined) : Effect.void,
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      const unasked = yield* h.service
        .subscribe(FAMILY)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(listening);
      const note = yield* h.create("note.md", "# Note");

      expect(yield* Fiber.join(asked)).toEqual([
        { type: "ready" },
        expect.objectContaining({ type: "changed", reason: "created", artifactKey: note.key }),
      ]);
      expect((yield* Fiber.join(unasked)).map((event) => event.type)).toEqual(["changed"]);
    }),
  ),
);

it.effect(
  "works with no remote, and creates, syncs, and disconnects an opt-in private remote",
  () => {
    const { gh, layer } = makeLayer();
    return Effect.gen(function* () {
      const h = yield* harness;
      const empty = yield* h.service.getRemote(FAMILY);
      expect(empty).toEqual({
        defaultGithubOrg: null,
        remoteUrl: null,
        remoteOwner: null,
        remoteRepo: null,
        remoteBranch: "main",
        visibility: null,
        lastSyncedAt: null,
        lastSyncError: null,
      });
      yield* h.create("local.md", "# Local only");
      expect(yield* codeOf(h.service.syncRemote({ projectId: FAMILY, direction: "push" }))).toBe(
        "remote_error",
      );
      expect(gh.calls).toEqual([]);

      expect(yield* codeOf(h.service.createRemote({ projectId: WORK }))).toBe("invalid_input");
      expect(yield* codeOf(h.service.setDefaultGithubOrg("-bad"))).toBe("invalid_input");
      expect(yield* h.service.setDefaultGithubOrg(" liminal ")).toEqual({
        defaultGithubOrg: "liminal",
      });

      const created = yield* h.service.createRemote({
        projectId: WORK,
        description: "Work artifacts",
      });
      expect(created).toMatchObject({
        defaultGithubOrg: "liminal",
        remoteOwner: "liminal",
        remoteRepo: "work-artifacts",
        visibility: "private",
        lastSyncError: null,
      });
      expect(gh.calls).toEqual([
        [
          "repo",
          "create",
          "liminal/work-artifacts",
          "--private",
          "--source=.",
          "--remote=origin",
          "--push",
          "--description",
          "Work artifacts",
        ],
      ]);
      expect(yield* h.gitText("work", ["log", "--format=%s"])).toBe("Start the artifact library");

      const bare = h.path.join(h.config.baseDir, "family-remote.git");
      yield* h.gitText("family", ["init", "-q", "--bare", bare]);
      const connected = yield* h.service.connectRemote({ projectId: FAMILY, remoteUrl: bare });
      expect([connected.remoteUrl, connected.visibility]).toEqual([bare, null]);
      const pushed = yield* h.service.syncRemote({ projectId: FAMILY, direction: "push" });
      assert(pushed.lastSyncedAt !== null);
      expect(yield* h.gitText("family", ["ls-remote", "--heads", "origin"])).toContain(
        "refs/heads/main",
      );

      const mirror = ProjectId.make("family-mirror");
      yield* h.service.connectRemote({ projectId: mirror, remoteUrl: bare });
      yield* h.service.syncRemote({ projectId: mirror, direction: "pull" });
      expect(h.paths((yield* h.listAll(mirror)).items)).toEqual(["local.md"]);
      yield* h.service.update({
        projectId: mirror,
        key: "path:local.md",
        content: "# From the mirror",
        actor: LEE,
      });
      yield* h.service.syncRemote({ projectId: mirror, direction: "push" });

      const familyNote = yield* h.service.update({
        projectId: FAMILY,
        key: "path:local.md",
        content: "# From family",
        actor: LEE,
      });
      expect(yield* codeOf(h.service.syncRemote({ projectId: FAMILY, direction: "both" }))).toBe(
        "remote_error",
      );
      const failed = yield* h.service.getRemote(FAMILY);
      expect(failed.lastSyncError).toContain("both changed");
      expect((yield* h.service.get({ projectId: FAMILY, key: familyNote.key })).content).toBe(
        "# From family",
      );

      const disconnected = yield* h.service.disconnectRemote(FAMILY);
      expect([disconnected.remoteUrl, disconnected.lastSyncError]).toEqual([null, null]);
      expect(yield* h.gitText("family", ["remote"])).toBe("");
      expect((yield* h.service.history({ projectId: FAMILY, key: familyNote.key })).length).toBe(2);
      expect((yield* h.service.get({ projectId: FAMILY, key: familyNote.key })).content).toBe(
        "# From family",
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses links into .git or .t3-artifacts, and symlinks committed to history", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.create("notes/secret.md", "TOP-SECRET");
      yield* h.fs.symlink("../.git", h.onDisk("family", "notes/g"));
      yield* h.fs.symlink("../.t3-artifacts", h.onDisk("family", "notes/m"));
      yield* h.fs.symlink("..", h.onDisk("family", "notes/up"));
      for (const relativePath of [
        "notes/g/config",
        "notes/g/HEAD",
        "notes/m/meta.json",
        "notes/up/notes/secret.md",
      ]) {
        expect({
          relativePath,
          get: yield* codeOf(h.service.get({ projectId: FAMILY, key: `path:${relativePath}` })),
          target: yield* codeOf(
            h.service.resolveArtifactTarget({ projectId: FAMILY, path: relativePath }),
          ),
          bytes: yield* codeOf(h.service.readArtifactFileBytes(FAMILY, relativePath)),
        }).toEqual({
          relativePath,
          get: "invalid_path",
          target: "invalid_path",
          bytes: "invalid_path",
        });
      }
      for (const link of ["notes/g", "notes/m", "notes/up"]) {
        yield* h.fs.remove(h.onDisk("family", link));
      }

      const commitByHand = (paths: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          yield* h.gitText("family", ["add", "--", ...paths]);
          yield* h.gitText("family", [
            "-c",
            "user.name=Hand",
            "-c",
            "user.email=hand@t3.local",
            "commit",
            "-q",
            "-m",
            "by hand",
          ]);
          return yield* h.gitText("family", ["rev-parse", "HEAD"]);
        });
      const link = yield* h.create("notes/link.md", "regular");
      yield* h.fs.remove(h.onDisk("family", "notes/link.md"));
      yield* h.fs.symlink("secret.md", h.onDisk("family", "notes/link.md"));
      const linkRev = yield* commitByHand(["notes/link.md"]);
      yield* h.fs.remove(h.onDisk("family", "notes/link.md"));
      yield* h.writeOutOfBand("notes/link.md", "regular now");
      yield* h.service.update({
        projectId: FAMILY,
        key: link.key,
        content: "regular now",
        actor: LEE,
      });
      expect(
        yield* codeOf(h.service.get({ projectId: FAMILY, key: link.key, revision: linkRev })),
      ).toBe("invalid_path");
      expect(
        yield* codeOf(
          h.service.restore({ projectId: FAMILY, key: link.key, revision: linkRev, actor: LEE }),
        ),
      ).toBe("invalid_path");
      expect((yield* h.fs.lstat(h.onDisk("family", "notes/link.md"))).type).toBe("File");

      const trip = yield* h.site("trip", { "index.html": "<p>v1</p>" });
      yield* h.fs.symlink("../notes/secret.md", h.onDisk("family", "trip/leak.md"));
      const siteRev = yield* commitByHand(["trip/leak.md"]);
      const old = yield* h.service.get({ projectId: FAMILY, key: trip.key, revision: siteRev });
      expect(old.siteFiles?.map((file) => file.relativePath)).toEqual(["index.html"]);
      yield* h.service.restore({ projectId: FAMILY, key: trip.key, revision: siteRev, actor: LEE });
      expect(yield* h.fs.readDirectory(h.onDisk("family", "trip"))).toEqual(["index.html"]);
    }),
  ),
);

it.effect("refuses a project T3 does not know, and creates no folder for it", () =>
  Effect.gen(function* () {
    yield* registerProject(FAMILY);
    const h = yield* harness;
    const created = yield* h.create("notes/known.md", "# Known\n");
    expect(created.projectId).toBe(FAMILY);

    const ghostCreate = yield* h.service
      .create({ projectId: WORK, path: "notes/orphan.md", content: "x", actor: PATRICK })
      .pipe(Effect.flip);
    expect(ghostCreate).toMatchObject({ code: "not_found", message: "No project has id work." });
    const attempts: ReadonlyArray<Effect.Effect<unknown, { readonly code: string }>> = [
      h.service.list({ projectId: WORK }),
      h.service.get({ projectId: WORK, key: created.key }),
      h.service.history({ projectId: WORK, key: created.key }),
      h.service.getRemote(WORK),
      h.service.disconnectRemote(WORK),
      h.service.resolveArtifactTarget({ projectId: WORK, path: "notes/known.md" }),
    ];
    for (const attempt of attempts) {
      expect(yield* codeOf(attempt)).toBe("not_found");
    }
    expect(yield* h.fs.exists(h.projectDir("work"))).toBe(false);
  }).pipe(
    Effect.provide(
      makeLayer().layer.pipe(
        Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      ),
    ),
  ),
);

const MCP_UUID = "6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b";
const MCP_PROJECT = ProjectId.make(`mcp:${MCP_UUID}`);
const MCP_SEGMENT = `mcp%3A${MCP_UUID}`;

it.effect("runs the whole artifact lifecycle in a project whose id is mcp:<uuid>", () => {
  const { gh, layer } = makeLayer();
  return Effect.gen(function* () {
    const h = yield* harness;
    const dir = h.path.join(h.config.artifactsDir, "projects", MCP_SEGMENT);
    const git = (args: ReadonlyArray<string>) => h.gitText(MCP_SEGMENT, args);

    const plan = yield* h.service.create({
      projectId: MCP_PROJECT,
      path: "notes/plan.md",
      content: "# Plan\nv1",
      actor: PATRICK,
    });
    expect(plan).toMatchObject({
      projectId: MCP_PROJECT,
      path: "notes/plan.md",
      viewerPath: `/artifacts/${MCP_SEGMENT}/notes/plan.md?id=${plan.artifactId}`,
      directPath: `/api/artifacts/direct/${MCP_SEGMENT}/notes/plan.md?id=${plan.artifactId}`,
    });
    const trip = yield* h.site(
      "trips/companion",
      { "index.html": "<title>Companion</title>", "app.js": "x" },
      MCP_PROJECT,
    );
    expect([trip.kind, trip.fileCount]).toEqual(["site", 2]);

    expect(yield* h.fs.readDirectory(h.path.join(h.config.artifactsDir, "projects"))).toEqual([
      MCP_SEGMENT,
    ]);
    expect(yield* h.fs.exists(h.path.join(dir, "notes", "plan.md"))).toBe(true);
    expect((yield* h.fs.stat(h.config.artifactsDir)).mode & 0o777).toBe(0o700);
    expect((yield* h.fs.stat(dir)).mode & 0o777).toBe(0o700);

    expect(h.paths((yield* h.listAll(MCP_PROJECT)).items)).toEqual([
      "notes/plan.md",
      "trips/companion",
    ]);
    expect((yield* h.service.get({ projectId: MCP_PROJECT, key: plan.key })).content).toBe(
      "# Plan\nv1",
    );
    const v2 = yield* h.service.update({
      projectId: MCP_PROJECT,
      key: plan.key,
      content: "# Plan\nv2",
      expectedRevision: plan.revision,
      actor: LEE,
    });
    const moved = yield* h.service.move({
      projectId: MCP_PROJECT,
      key: plan.key,
      toPath: "archive/plan.md",
      actor: LEE,
    });
    expect(moved.moved.map((item) => [item.artifactId, item.toPath])).toEqual([
      [plan.artifactId, "archive/plan.md"],
    ]);
    const restored = yield* h.service.restore({
      projectId: MCP_PROJECT,
      key: plan.key,
      revision: plan.revision,
      actor: LEE,
    });
    expect([restored.path, restored.key]).toEqual(["archive/plan.md", plan.key]);
    expect((yield* h.service.get({ projectId: MCP_PROJECT, key: plan.key })).content).toBe(
      "# Plan\nv1",
    );
    expect(
      (yield* h.service.history({ projectId: MCP_PROJECT, key: plan.key })).map((e) => e.message),
    ).toEqual([
      `Restore archive/plan.md from ${plan.revision.slice(0, 7)}`,
      "Move notes/plan.md to archive/plan.md",
      "Update notes/plan.md",
      "Create notes/plan.md",
    ]);
    expect(v2.revision).not.toBe(plan.revision);
    yield* h.service.delete({ projectId: MCP_PROJECT, key: trip.key, actor: LEE });
    expect(h.paths((yield* h.listAll(MCP_PROJECT)).items)).toEqual(["archive/plan.md"]);

    yield* h.service.setDefaultGithubOrg("liminal");
    const remote = yield* h.service.createRemote({ projectId: MCP_PROJECT, repoName: "  " });
    expect([remote.remoteOwner, remote.remoteRepo]).toEqual([
      "liminal",
      `mcp-${MCP_UUID}-artifacts`,
    ]);
    expect(gh.calls[0]?.[2]).toBe(`liminal/mcp-${MCP_UUID}-artifacts`);

    expect(yield* git(["fsck", "--full", "--no-progress"])).toBe("");
    const meta = JSON.parse(
      yield* h.fs.readFileString(h.path.join(dir, ".t3-artifacts", "meta.json")),
    ) as { readonly version: number; readonly artifacts: Record<string, { path: string }> };
    expect(Object.values(meta.artifacts).map((entry) => entry.path)).toEqual(["archive/plan.md"]);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps mcp:<uuid> projects apart from look-alike ids and ordinary uuid projects", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const ids = [
        [MCP_PROJECT, MCP_SEGMENT],
        [ProjectId.make(`mcp_${MCP_UUID}`), `mcp_${MCP_UUID}`],
        [ProjectId.make(`mcp%3A${MCP_UUID}`), `mcp%253A${MCP_UUID}`],
        [ProjectId.make(MCP_UUID), MCP_UUID],
      ] as const;
      for (const [projectId] of ids) {
        yield* h.service.create({
          projectId,
          path: "notes/owner.md",
          content: `# ${projectId}`,
          actor: PATRICK,
        });
      }
      expect(
        (yield* h.fs.readDirectory(h.path.join(h.config.artifactsDir, "projects"))).toSorted(),
      ).toEqual(ids.map(([, segment]) => segment).toSorted());
      for (const [projectId, segment] of ids) {
        const items = (yield* h.listAll(projectId)).items;
        expect(items.map((item) => [item.projectId, item.path])).toEqual([
          [projectId, "notes/owner.md"],
        ]);
        expect(
          (yield* h.service.get({ projectId, key: "path:notes/owner.md" })).content,
          projectId,
        ).toBe(`# ${projectId}`);
        expect(yield* h.fs.readFileString(h.onDisk(segment, "notes/owner.md")), segment).toBe(
          `# ${projectId}`,
        );
      }
    }),
  ),
);

it("names the default GitHub repository after the project id, in characters GitHub accepts", () => {
  expect(ArtifactService.defaultGithubRepoName("work")).toBe("work-artifacts");
  expect(ArtifactService.defaultGithubRepoName(`mcp:${MCP_UUID}`)).toBe(
    `mcp-${MCP_UUID}-artifacts`,
  );
  expect(ArtifactService.defaultGithubRepoName(":::")).toBe("project-artifacts");
  expect(ArtifactService.defaultGithubRepoName(`:${"a".repeat(120)}`)).toBe(
    `${"a".repeat(90)}-artifacts`,
  );
  expect(ArtifactService.defaultGithubRepoName(`${"a".repeat(89)}:b`)).toBe(
    `${"a".repeat(89)}-artifacts`,
  );
});

const archiveFolderOf = (artifactId: string) => `.t3-artifacts/archive/${artifactId}`;

it.effect(
  "archives a file and a site out of the library, keeps them readable by id, and lists them by status",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const v1 = yield* h.create("travel/drive.md", "# Drive\n\nv1\n");
        const v2 = yield* h.service.update({
          projectId: FAMILY,
          key: v1.key,
          content: "# Drive\n\nv2\n",
          actor: LEE,
        });
        const companion = yield* h.site("travel/companion", {
          "index.html": "<title>Companion</title>",
          "app.js": "console.log(1)",
        });
        yield* h.create("notes/keep.md", "# Keep\n");
        assert(v1.artifactId !== null && companion.artifactId !== null);

        const archived = yield* h.service.archive({ projectId: FAMILY, key: v1.key, actor: LEE });
        expect(archived).toMatchObject({
          key: v1.key,
          path: "travel/drive.md",
          folder: "travel",
          title: "Drive",
          viewerPath: `/artifacts/family/travel/drive.md?id=${v1.artifactId}`,
        });
        expect(archived.archivedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
        expect(yield* h.fs.exists(h.onDisk("family", "travel/drive.md"))).toBe(false);
        const storage = `${archiveFolderOf(v1.artifactId)}/drive.md`;
        expect(yield* h.fs.readFileString(h.onDisk("family", storage))).toBe("# Drive\n\nv2\n");
        expect(yield* h.gitText("family", ["log", "-1", "--format=%B"])).toContain(
          `Archive travel/drive.md\n\nT3-Actor: user:Lee\nT3-Artifact-Id: ${v1.artifactId}`,
        );
        expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");

        const site = yield* h.service.archive({
          projectId: FAMILY,
          key: "path:travel/companion",
          actor: LEE,
        });
        expect([site.key, site.kind, site.fileCount, site.entryPath]).toEqual([
          companion.key,
          "site",
          2,
          "travel/companion/index.html",
        ]);

        expect(h.paths((yield* h.listAll()).items)).toEqual(["notes/keep.md"]);
        const archivedList = yield* h.service.list({ projectId: FAMILY, status: "archived" });
        expect(
          archivedList.items.map((item) => [item.path, item.archivedAt !== undefined]),
        ).toEqual([
          ["travel/companion", true],
          ["travel/drive.md", true],
        ]);
        expect(
          h.paths((yield* h.service.list({ projectId: FAMILY, status: "all" })).items),
        ).toEqual(["notes/keep.md", "travel/companion", "travel/drive.md"]);
        const filtered = (filters: { folder?: string; query?: string; kind?: "site" }) =>
          h.service
            .list({ projectId: FAMILY, status: "archived", ...filters })
            .pipe(Effect.map((page) => h.paths(page.items)));
        expect(yield* filtered({ query: "drive" })).toEqual(["travel/drive.md"]);
        expect(yield* filtered({ folder: "travel" })).toHaveLength(2);
        expect(yield* filtered({ kind: "site" })).toEqual(["travel/companion"]);

        const read = yield* h.service.get({ projectId: FAMILY, key: v1.key });
        expect([read.content, read.artifact.archivedAt]).toEqual([
          "# Drive\n\nv2\n",
          archived.archivedAt,
        ]);
        const byPath = yield* h.service.get({ projectId: FAMILY, key: "travel/drive.md" });
        expect(byPath.artifact.key).toBe(v1.key);
        const old = yield* h.service.get({ projectId: FAMILY, key: v1.key, revision: v1.revision });
        expect(old.content).toBe("# Drive\n\nv1\n");
        const history = yield* h.service.history({ projectId: FAMILY, key: v1.key });
        expect(history.map((entry) => entry.message)).toEqual([
          "Archive travel/drive.md",
          "Update travel/drive.md",
          "Create travel/drive.md",
        ]);
        expect(history[1]?.sha).toBe(v2.revision);

        const siteFile = yield* h.service.readSiteFile({
          projectId: FAMILY,
          key: companion.key,
          relativePath: "app.js",
        });
        expect(siteFile.content).toBe("console.log(1)");
        const zip = yield* h.service.exportSiteZip(FAMILY, companion.key);
        expect(zip.fileName).toBe("companion.zip");
        expect(
          (yield* extractZipEntries(zip.bytes, { stripSingleRootDir: false })).map(
            (entry) => entry.relativePath,
          ),
        ).toEqual(["companion/app.js", "companion/index.html"]);

        const fileTarget = yield* h.service.resolveArtifactTarget({
          projectId: FAMILY,
          path: "travel/drive.md",
          artifactId: v1.artifactId,
        });
        expect([fileTarget.artifactPath, fileTarget.source.type]).toEqual([storage, "working"]);
        const assetTarget = yield* h.service.resolveArtifactTarget({
          projectId: FAMILY,
          path: "travel/companion/app.js",
          artifactId: companion.artifactId,
        });
        expect(assetTarget.filePath).toBe(
          `${archiveFolderOf(companion.artifactId)}/companion/app.js`,
        );
        expect(
          yield* codeOf(
            h.service.resolveArtifactTarget({ projectId: FAMILY, path: "travel/drive.md" }),
          ),
        ).toBe("not_found");
        const oldTarget = yield* h.service.resolveArtifactTarget({
          projectId: FAMILY,
          path: "travel/drive.md",
          artifactId: v1.artifactId,
          revision: v1.revision,
        });
        expect(oldTarget.artifactPath).toBe("travel/drive.md");
        const archivedIdentity = { artifactId: v1.artifactId, grantVersion: 1 };
        expect(fileTarget.identity).toEqual(archivedIdentity);
        expect(yield* h.service.holdsIdentity(FAMILY, storage, archivedIdentity)).toBe(true);
        expect(yield* h.service.holdsIdentity(FAMILY, storage, { artifactId: v1.artifactId })).toBe(
          false,
        );
        expect(
          yield* h.service.holdsIdentity(FAMILY, "travel/drive.md", { artifactId: v1.artifactId }),
        ).toBe(false);

        const refusals = {
          update: yield* codeOf(
            h.service.update({ projectId: FAMILY, key: v1.key, content: "x", actor: LEE }),
          ),
          move: yield* codeOf(
            h.service.move({ projectId: FAMILY, key: v1.key, toPath: "moved.md", actor: LEE }),
          ),
          moveByPath: yield* codeOf(
            h.service.move({
              projectId: FAMILY,
              key: "travel/drive.md",
              toPath: "moved.md",
              actor: LEE,
            }),
          ),
          restore: yield* codeOf(
            h.service.restore({
              projectId: FAMILY,
              key: v1.key,
              revision: v1.revision,
              actor: LEE,
            }),
          ),
          archiveAgain: yield* codeOf(
            h.service.archive({ projectId: FAMILY, key: v1.key, actor: LEE }),
          ),
          unarchiveActive: yield* codeOf(
            h.service.unarchive({ projectId: FAMILY, key: "notes/keep.md", actor: LEE }),
          ),
        };
        expect(refusals).toEqual({
          update: "invalid_input",
          move: "invalid_input",
          moveByPath: "invalid_input",
          restore: "invalid_input",
          archiveAgain: "invalid_input",
          unarchiveActive: "invalid_input",
        });
        expect(yield* h.fs.readFileString(h.onDisk("family", storage))).toBe("# Drive\n\nv2\n");

        const restored = yield* h.service.unarchive({ projectId: FAMILY, key: v1.key, actor: LEE });
        expect([restored.path, restored.key, restored.archivedAt]).toEqual([
          "travel/drive.md",
          v1.key,
          undefined,
        ]);
        expect(yield* h.fs.readFileString(h.onDisk("family", "travel/drive.md"))).toBe(
          "# Drive\n\nv2\n",
        );
        expect(yield* h.fs.exists(h.onDisk("family", archiveFolderOf(v1.artifactId)))).toBe(false);
        expect(yield* h.fs.exists(h.onDisk("family", archiveFolderOf(companion.artifactId)))).toBe(
          true,
        );
        expect(h.paths((yield* h.listAll()).items)).toEqual(["notes/keep.md", "travel/drive.md"]);
        const after = yield* h.service.history({ projectId: FAMILY, key: v1.key });
        expect(after.map((entry) => entry.message).slice(0, 2)).toEqual([
          "Restore travel/drive.md from archive",
          "Archive travel/drive.md",
        ]);
        expect(restored.revision).toBe(after[0]?.sha);
        const atArchive = yield* h.service.get({
          projectId: FAMILY,
          key: v1.key,
          revision: after[1]?.sha ?? "",
        });
        expect(atArchive.content).toBe("# Drive\n\nv2\n");
        const v1Again = yield* h.service.get({
          projectId: FAMILY,
          key: v1.key,
          revision: v1.revision,
        });
        expect(v1Again.content).toBe("# Drive\n\nv1\n");
        expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");

        yield* h.service.unarchive({ projectId: FAMILY, key: companion.key, actor: LEE });
        expect(yield* h.fs.exists(h.onDisk("family", ".t3-artifacts/archive"))).toBe(false);
      }),
    ),
);

it.effect("archives an untracked file with a fresh id, and refuses plain folders", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.writeOutOfBand("loose/notes.md", "# Loose\n");
      yield* h.create("folder/a.md", "a");
      const archived = yield* h.service.archive({
        projectId: FAMILY,
        key: "path:loose/notes.md",
        actor: LEE,
      });
      assert(archived.artifactId !== null);
      expect(archived.artifactId).toMatch(/^art_[0-9a-f-]{36}$/);
      expect([archived.key, archived.path, archived.title]).toEqual([
        archived.artifactId,
        "loose/notes.md",
        "Loose",
      ]);
      const meta = JSON.parse(
        yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json")),
      );
      expect(meta.artifacts[archived.artifactId]).toMatchObject({
        path: "loose/notes.md",
        archived: { storagePath: `${archiveFolderOf(archived.artifactId)}/notes.md` },
      });

      expect(
        yield* codeOf(h.service.archive({ projectId: FAMILY, key: "folder", actor: LEE })),
      ).toBe("invalid_input");
      expect(
        yield* codeOf(h.service.archive({ projectId: FAMILY, key: "missing.md", actor: LEE })),
      ).toBe("not_found");
      expect(yield* h.fs.exists(h.onDisk("family", "folder/a.md"))).toBe(true);
    }),
  ),
);

it.effect(
  "lets a new artifact take an archived one's path, and keeps both archive records apart",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const first = yield* h.create("travel/drive.md", "first");
        yield* h.service.archive({ projectId: FAMILY, key: first.key, actor: LEE });
        const second = yield* h.create("travel/drive.md", "second");
        expect(second.key).not.toBe(first.key);
        expect((yield* h.service.get({ projectId: FAMILY, key: first.key })).content).toBe("first");
        expect(
          (yield* h.service.get({ projectId: FAMILY, key: "path:travel/drive.md" })).artifact.key,
        ).toBe(second.key);
        const occupant = yield* h.service.resolveArtifactTarget({
          projectId: FAMILY,
          path: "travel/drive.md",
        });
        expect(occupant.identity).toEqual({ artifactId: second.artifactId, grantVersion: 0 });

        const collision = yield* h.service
          .unarchive({ projectId: FAMILY, key: first.key, actor: LEE })
          .pipe(Effect.flip);
        expect([collision.code, collision.message]).toEqual([
          "already_exists",
          "travel/drive.md already exists. Choose another path to restore.",
        ]);
        expect(yield* h.fs.readFileString(h.onDisk("family", "travel/drive.md"))).toBe("second");
        expect((yield* h.service.get({ projectId: FAMILY, key: first.key })).content).toBe("first");

        yield* TestClock.adjust("1 second");
        yield* h.service.archive({ projectId: FAMILY, key: second.key, actor: LEE });
        const pageOne = yield* h.service.list({ projectId: FAMILY, status: "archived", limit: 1 });
        assert(pageOne.nextCursor !== null);
        const pageTwo = yield* h.service.list({
          projectId: FAMILY,
          status: "archived",
          limit: 1,
          cursor: pageOne.nextCursor,
        });
        expect(pageTwo.nextCursor).toBeNull();
        expect(
          [...pageOne.items, ...pageTwo.items].map((item) => [item.path, item.key]).toSorted(),
        ).toEqual(
          [
            ["travel/drive.md", first.key],
            ["travel/drive.md", second.key],
          ].toSorted(),
        );
        expect(
          (yield* h.service.get({ projectId: FAMILY, key: "travel/drive.md" })).artifact.key,
        ).toBe(second.key);

        const moved = yield* h.service.unarchive({
          projectId: FAMILY,
          key: first.key,
          toPath: "travel/drive-restored.md",
          actor: LEE,
        });
        expect([moved.path, moved.key]).toEqual(["travel/drive-restored.md", first.key]);
        yield* h.service.unarchive({ projectId: FAMILY, key: "travel/drive.md", actor: LEE });
        expect(h.paths((yield* h.listAll()).items)).toEqual([
          "travel/drive-restored.md",
          "travel/drive.md",
        ]);
        expect((yield* h.service.get({ projectId: FAMILY, key: "travel/drive.md" })).content).toBe(
          "second",
        );
        expect((yield* h.service.list({ projectId: FAMILY, status: "archived" })).items).toEqual(
          [],
        );
      }),
    ),
);

it.effect("deletes an archived artifact for good, archive folder and all", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const site = yield* h.site("travel/companion", { "index.html": "<p>hi</p>" });
      assert(site.artifactId !== null);
      yield* h.service.archive({ projectId: FAMILY, key: site.key, actor: LEE });
      const deleted = yield* h.service.delete({ projectId: FAMILY, key: site.key, actor: LEE });
      expect(deleted).toEqual({ deletedPath: "travel/companion", artifactId: site.artifactId });
      expect(yield* h.fs.exists(h.onDisk("family", archiveFolderOf(site.artifactId)))).toBe(false);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: site.key }))).toBe("not_found");
      expect((yield* h.service.list({ projectId: FAMILY, status: "all" })).items).toEqual([]);
      expect(yield* h.gitText("family", ["log", "-1", "--format=%s"])).toBe(
        "Delete travel/companion",
      );
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe("");
    }),
  ),
);

it.effect("never follows an archived artifact out of its own archive folder", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.create("notes/secret.md", "TOP-SECRET");
      const plain = yield* h.create("plain.md", "plain");
      const other = yield* h.create("other.md", "other");
      assert(plain.artifactId !== null && other.artifactId !== null);
      yield* h.service.archive({ projectId: FAMILY, key: plain.key, actor: LEE });
      yield* h.service.archive({ projectId: FAMILY, key: other.key, actor: LEE });
      const storage = h.onDisk("family", `${archiveFolderOf(plain.artifactId)}/plain.md`);

      yield* h.fs.remove(storage);
      yield* h.fs.symlink("../../../notes/secret.md", storage);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: plain.key }))).toBe(
        "invalid_path",
      );
      expect(
        yield* codeOf(
          h.service.resolveArtifactTarget({
            projectId: FAMILY,
            path: "plain.md",
            artifactId: plain.artifactId,
          }),
        ),
      ).toBe("invalid_path");
      expect(
        yield* codeOf(h.service.unarchive({ projectId: FAMILY, key: plain.key, actor: LEE })),
      ).toBe("invalid_path");
      expect(
        h.paths((yield* h.service.list({ projectId: FAMILY, status: "archived" })).items),
      ).toEqual(["other.md"]);
      expect(yield* h.fs.exists(h.onDisk("family", "plain.md"))).toBe(false);

      yield* h.fs.remove(storage);
      yield* h.fs.writeFileString(storage, "plain");
      const folder = h.onDisk("family", archiveFolderOf(plain.artifactId));
      yield* h.fs.rename(folder, `${folder}-real`);
      yield* h.fs.symlink(`${plain.artifactId}-real`, folder);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: plain.key }))).toBe(
        "invalid_path",
      );
      yield* h.fs.remove(folder);
      yield* h.fs.rename(`${folder}-real`, folder);
      expect((yield* h.service.get({ projectId: FAMILY, key: plain.key })).content).toBe("plain");

      const metaFile = h.onDisk("family", ".t3-artifacts/meta.json");
      const original = yield* h.fs.readFileString(metaFile);
      for (const storagePath of [
        "notes/secret.md",
        ".t3-artifacts/meta.json",
        `${archiveFolderOf(other.artifactId)}/other.md`,
        `${archiveFolderOf(plain.artifactId)}/../${other.artifactId}/other.md`,
      ]) {
        const meta = JSON.parse(original);
        meta.artifacts[plain.artifactId].archived.storagePath = storagePath;
        yield* h.fs.writeFileString(metaFile, JSON.stringify(meta));
        expect({
          storagePath,
          get: yield* codeOf(h.service.get({ projectId: FAMILY, key: plain.key })),
        }).toEqual({ storagePath, get: "invalid_path" });
      }
      yield* h.fs.writeFileString(metaFile, original);
    }),
  ),
);

it.effect("follows a link made before a move to the artifact once it is archived", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const made = yield* h.site("drafts/companion", { "index.html": "<p>hi</p>", "a.css": "a" });
      assert(made.artifactId !== null);
      yield* h.service.move({
        projectId: FAMILY,
        key: made.key,
        toPath: "travel/companion",
        actor: LEE,
      });
      yield* h.service.archive({ projectId: FAMILY, key: made.key, actor: LEE });
      const target = yield* h.service.resolveArtifactTarget({
        projectId: FAMILY,
        path: "drafts/companion/a.css",
        artifactId: made.artifactId,
      });
      expect([target.filePath, target.isSite, target.isSiteRoot]).toEqual([
        `${archiveFolderOf(made.artifactId)}/companion/a.css`,
        true,
        false,
      ]);
      expect(
        yield* codeOf(
          h.service.resolveArtifactTarget({ projectId: FAMILY, path: "drafts/companion" }),
        ),
      ).toBe("not_found");
    }),
  ),
);

it.effect(
  "an archived artifact's history follows its archive folder, not a new file at its old path",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const plan = yield* h.create("notes/plan.md", "# Plan\n");
        assert(plan.artifactId !== null);
        yield* h.service.archive({ projectId: FAMILY, key: plan.key, actor: LEE });
        const archivedEdit = yield* h.commitByHand(
          `${archiveFolderOf(plan.artifactId)}/plan.md`,
          "# Plan\n\nedited in the archive\n",
        );
        const replacement = yield* h.commitByHand("notes/plan.md", "# Someone else's plan\n");

        const shas = yield* shasOf(h.service, plan.key);
        expect(shas[0]).toBe(archivedEdit);
        expect(shas).not.toContain(replacement);
        expect((yield* h.service.get({ projectId: FAMILY, key: plan.key })).revision).toBe(
          archivedEdit,
        );
      }),
    ),
);

it.effect(
  "history follows an artifact through every path it was stored at, and no later occupant",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const packing = yield* h.create("trip/packing.md", "# Packing\n");
        assert(packing.artifactId !== null);
        yield* h.service.update({
          projectId: FAMILY,
          key: packing.key,
          content: "# Packing\n\n- hat\n",
          actor: LEE,
        });
        const preArchive = yield* h.commitByHand("trip/packing.md", "# Packing\n\n- hat\n- sun\n");
        expect((yield* shasOf(h.service, packing.key))[0]).toBe(preArchive);

        yield* h.service.archive({ projectId: FAMILY, key: packing.key, actor: LEE });
        expect(yield* shasOf(h.service, packing.key)).toContain(preArchive);
        expect(
          (yield* h.service.get({ projectId: FAMILY, key: packing.key, revision: preArchive }))
            .content,
        ).toBe("# Packing\n\n- hat\n- sun\n");
        const whileArchived = yield* h.commitByHand(
          `${archiveFolderOf(packing.artifactId)}/packing.md`,
          "# Packing\n\nedited in the archive\n",
        );
        expect((yield* shasOf(h.service, packing.key))[0]).toBe(whileArchived);

        const replacement = yield* h.create("trip/packing.md", "# Other\n");
        const replacementEdit = yield* h.commitByHand("trip/packing.md", "# Other\n\nmore\n");
        expect(yield* shasOf(h.service, packing.key)).not.toContain(replacementEdit);
        expect((yield* shasOf(h.service, replacement.key))[0]).toBe(replacementEdit);

        yield* h.service.unarchive({
          projectId: FAMILY,
          key: packing.key,
          toPath: "trip/packing-restored.md",
          actor: LEE,
        });
        const postRestore = yield* h.commitByHand(
          "trip/packing-restored.md",
          "# Packing\n\nback\n",
        );
        const shas = yield* shasOf(h.service, packing.key);
        expect(shas[0]).toBe(postRestore);
        expect(shas).toEqual(expect.arrayContaining([preArchive, whileArchived, postRestore]));
        expect(shas).not.toContain(replacementEdit);
        expect((yield* h.service.get({ projectId: FAMILY, key: packing.key })).revision).toBe(
          postRestore,
        );
      }),
    ),
);

it.effect("a plain folder at an archived artifact's old path leaves path keys to the archive", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const plan = yield* h.create("day-plan.md", "# Day plan\n");
      yield* h.service.archive({ projectId: FAMILY, key: plan.key, actor: LEE });
      yield* h.create("day-plan.md/notes.md", "# Notes\n");

      for (const key of ["day-plan.md", "path:day-plan.md"]) {
        const read = yield* h.service.get({ projectId: FAMILY, key });
        expect({ key, found: read.artifact.key, content: read.content }).toEqual({
          key,
          found: plan.key,
          content: "# Day plan\n",
        });
        const history = yield* h.service.history({ projectId: FAMILY, key });
        expect(history[0]?.message).toBe("Archive day-plan.md");
      }
      expect(
        yield* codeOf(h.service.unarchive({ projectId: FAMILY, key: "day-plan.md", actor: LEE })),
      ).toBe("already_exists");
      const refusal = yield* h.service
        .archive({ projectId: FAMILY, key: "day-plan.md", actor: LEE })
        .pipe(Effect.flip);
      expect([refusal.code, refusal.message]).toEqual([
        "invalid_input",
        "day-plan.md is a folder; archive the artifacts in it one by one.",
      ]);

      const moved = yield* h.service.move({
        projectId: FAMILY,
        key: "day-plan.md",
        toPath: "day-plans",
        actor: LEE,
      });
      expect([moved.fromPath, moved.toPath, moved.moved.map((item) => item.toPath)]).toEqual([
        "day-plan.md",
        "day-plans",
        ["day-plans/notes.md"],
      ]);
      const stillArchived = yield* h.service.get({ projectId: FAMILY, key: plan.key });
      expect([stillArchived.artifact.path, stillArchived.artifact.archivedAt]).toEqual([
        "day-plan.md",
        expect.any(String),
      ]);
      yield* h.create("day-plan.md/again.md", "# Again\n");
      const restored = yield* h.service.unarchive({
        projectId: FAMILY,
        key: "day-plan.md",
        toPath: "day-plan-restored.md",
        actor: LEE,
      });
      expect([restored.key, restored.path]).toEqual([plan.key, "day-plan-restored.md"]);
    }),
  ),
);

it.effect("never lets an archived artifact link to the manifest, Git, or another archive", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const plain = yield* h.create("plain.md", "plain");
      const other = yield* h.create("other.md", "other");
      assert(plain.artifactId !== null && other.artifactId !== null);
      yield* h.service.archive({ projectId: FAMILY, key: plain.key, actor: LEE });
      yield* h.service.archive({ projectId: FAMILY, key: other.key, actor: LEE });
      const storage = h.onDisk("family", `${archiveFolderOf(plain.artifactId)}/plain.md`);
      for (const link of [
        "../../meta.json",
        "../../../.git/HEAD",
        `../${other.artifactId}/other.md`,
      ]) {
        yield* h.fs.remove(storage);
        yield* h.fs.symlink(link, storage);
        expect({
          link,
          get: yield* codeOf(h.service.get({ projectId: FAMILY, key: plain.key })),
          target: yield* codeOf(
            h.service.resolveArtifactTarget({
              projectId: FAMILY,
              path: "plain.md",
              artifactId: plain.artifactId,
            }),
          ),
        }).toEqual({ link, get: "invalid_path", target: "invalid_path" });
      }
    }),
  ),
);

it.effect("keeps an untracked file's earlier commits once archiving gives it an id", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.create("keep.md", "# Keep\n");
      const c1 = yield* h.commitByHand("loose.md", "# Loose\n\none\n");
      const c2 = yield* h.commitByHand("loose.md", "# Loose\n\ntwo\n");
      const archived = yield* h.service.archive({
        projectId: FAMILY,
        key: "loose.md",
        actor: LEE,
      });
      const c3 = (yield* shasOf(h.service, archived.key))[0];
      expect(yield* shasOf(h.service, archived.key)).toEqual([c3, c2, c1]);
      const contentAt = (revision: string) =>
        h.service
          .get({ projectId: FAMILY, key: archived.key, revision })
          .pipe(Effect.map((read) => read.content));
      expect(yield* contentAt(c2)).toBe("# Loose\n\ntwo\n");
      expect(yield* contentAt(c1)).toBe("# Loose\n\none\n");

      const restored = yield* h.service.unarchive({
        projectId: FAMILY,
        key: archived.key,
        actor: LEE,
      });
      expect(yield* shasOf(h.service, archived.key)).toEqual([restored.revision, c3, c2, c1]);
      expect(yield* contentAt(c1)).toBe("# Loose\n\none\n");

      yield* h.service.archive({ projectId: FAMILY, key: archived.key, actor: LEE });
      yield* h.create("loose.md", "# Taken\n");
      const collision = yield* h.service.unarchive({
        projectId: FAMILY,
        key: archived.key,
        toPath: "loose-restored.md",
        actor: LEE,
      });
      const shas = yield* shasOf(h.service, archived.key);
      expect(shas[0]).toBe(collision.revision);
      expect(shas.slice(-3)).toEqual([c3, c2, c1]);
      expect(yield* contentAt(c1)).toBe("# Loose\n\none\n");
    }),
  ),
);

it.effect("adopting an untracked file never takes an earlier, deleted artifact's commits", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const old = yield* h.create("loose.md", "# Old\n");
      yield* h.service.delete({ projectId: FAMILY, key: old.key, actor: LEE });
      const oldShas = yield* h.gitText("family", ["log", "--format=%H"]);
      const c1 = yield* h.commitByHand("loose.md", "# New\n");
      const adopted = yield* h.service.update({
        projectId: FAMILY,
        key: "loose.md",
        content: "# New\n\nedited\n",
        actor: LEE,
      });
      expect(yield* shasOf(h.service, adopted.key)).toEqual([adopted.revision, c1]);
      for (const sha of oldShas.split("\n")) {
        expect({
          sha,
          code: yield* codeOf(
            h.service.get({ projectId: FAMILY, key: adopted.key, revision: sha }),
          ),
        }).toEqual({ sha, code: "not_found" });
      }

      const moved = yield* h.commitByHand("drafts/plan.md", "# Plan\n");
      yield* h.service.move({
        projectId: FAMILY,
        key: "drafts/plan.md",
        toPath: "plans/plan.md",
        actor: LEE,
      });
      const plan = yield* h.service.get({ projectId: FAMILY, key: "plans/plan.md" });
      expect((yield* shasOf(h.service, plan.artifact.key)).at(-1)).toBe(moved);

      const fresh = yield* h.create("again.md", "# Again\n");
      yield* h.service.delete({ projectId: FAMILY, key: fresh.key, actor: LEE });
      const reborn = yield* h.create("again.md", "# Reborn\n");
      expect(yield* shasOf(h.service, reborn.key)).toEqual([reborn.revision]);
      const meta = JSON.parse(
        yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json")),
      );
      expect(meta.artifacts[reborn.key].adoptedFrom).toBeUndefined();
      expect(meta.artifacts[adopted.key].adoptedFrom).toBe("loose.md");
    }),
  ),
);

it.effect(
  "a site made at an archived artifact's old folder never hides it or blocks a choice",
  () =>
    withService(
      Effect.gen(function* () {
        const h = yield* harness;
        const plan = yield* h.create("converted-folder/plan.md", "# Plan\n");
        yield* h.service.archive({ projectId: FAMILY, key: plan.key, actor: LEE });
        yield* h.fs.remove(h.onDisk("family", "converted-folder"), { recursive: true });
        yield* h.site("converted-folder", { "index.html": "<p>site</p>", "app.js": "1" });

        for (const key of ["converted-folder/plan.md", "path:converted-folder/plan.md"]) {
          const read = yield* h.service.get({ projectId: FAMILY, key });
          expect({ key, found: read.artifact.key }).toEqual({ key, found: plan.key });
          expect((yield* h.service.history({ projectId: FAMILY, key }))[0]?.message).toBe(
            "Archive converted-folder/plan.md",
          );
        }
        expect(
          yield* codeOf(h.service.get({ projectId: FAMILY, key: "converted-folder/app.js" })),
        ).toBe("invalid_path");
        expect(
          yield* codeOf(
            h.service.archive({ projectId: FAMILY, key: "converted-folder/plan.md", actor: LEE }),
          ),
        ).toBe("invalid_input");
        const blocked = yield* h.service
          .unarchive({ projectId: FAMILY, key: plan.key, actor: LEE })
          .pipe(Effect.flip);
        expect([blocked.code, blocked.message]).toEqual([
          "already_exists",
          "converted-folder/plan.md cannot be restored because converted-folder is now a site. Choose another path to restore.",
        ]);
        const restored = yield* h.service.unarchive({
          projectId: FAMILY,
          key: plan.key,
          toPath: "plan-restored.md",
          actor: LEE,
        });
        expect([restored.key, restored.path]).toEqual([plan.key, "plan-restored.md"]);
      }),
    ),
);

it.effect("an adopted file keeps a folder move made for a sibling artifact", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.create("mix/tracked.md", "# Tracked\n");
      yield* h.commitByHand("mix/loose.md", "# Loose\n");
      yield* h.service.move({ projectId: FAMILY, key: "mix", toPath: "moved-mix", actor: LEE });
      const moveSha = yield* h.gitText("family", ["rev-parse", "HEAD"]);
      expect(yield* shasOf(h.service, "moved-mix/loose.md")).toContain(moveSha);
      const contentAt = (key: string, revision: string) =>
        h.service
          .get({ projectId: FAMILY, key, revision })
          .pipe(Effect.map((read) => read.content));
      expect(yield* contentAt("moved-mix/loose.md", moveSha)).toBe("# Loose\n");

      const archived = yield* h.service.archive({
        projectId: FAMILY,
        key: "moved-mix/loose.md",
        actor: LEE,
      });
      expect(yield* shasOf(h.service, archived.key)).toContain(moveSha);
      expect(yield* contentAt(archived.key, moveSha)).toBe("# Loose\n");

      yield* h.service.unarchive({ projectId: FAMILY, key: archived.key, actor: LEE });
      expect(yield* shasOf(h.service, archived.key)).toContain(moveSha);
      expect(yield* contentAt(archived.key, moveSha)).toBe("# Loose\n");
    }),
  ),
);
