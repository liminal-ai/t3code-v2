import { assert, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactCreateInput, ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { createAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ArtifactGit from "./ArtifactGit.ts";
import * as ArtifactLinkStore from "./ArtifactLinkStore.ts";
import * as ArtifactService from "./ArtifactService.ts";
import { LEE, PATRICK, makeGhMock } from "./Artifacts.testkit.ts";
import { createZipBuffer, extractZipEntries } from "./ArtifactZip.ts";

const FAMILY = ProjectId.make("family");
const WORK = ProjectId.make("work");
const T1 = ThreadId.make("thread-one");
const T2 = ThreadId.make("thread-two");
const decoder = new TextDecoder();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3, 255]);

const makeLayer = () => {
  const gh = makeGhMock();
  const layer = ArtifactService.layer.pipe(
    Layer.provideMerge(ArtifactLinkStore.layer),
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
  const listAll = (projectId: ProjectId = FAMILY) =>
    service.list({ projectId, scope: "project", limit: 500 });
  const paths = (items: ReadonlyArray<ArtifactSummary>) => items.map((item) => item.path);
  const threadList = (threadId: ThreadId) =>
    service.list({ projectId: FAMILY, scope: "thread", threadId, limit: 500 });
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
    threadList,
    writeOutOfBand,
    gitText,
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
          viewerPath: "/artifacts/family/trips/florida/packing-checklist.md",
          directPath: "/api/artifacts/direct/family/trips/florida/packing-checklist.md",
          attachedToThread: false,
          attachedThreadIds: [],
        });
        assert(packing.revision !== null);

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
      const listed = yield* h.service.list({ projectId: WORK, scope: "project" });
      expect(listed).toEqual({
        items: [],
        nextCursor: null,
        totalCount: 0,
        missingAttachments: [],
      });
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
        revision: null,
        title: "Dropped in",
      });
      yield* h.service.get({ projectId: FAMILY, key: "path:inbox/untracked.md" });
      yield* h.service.get({ projectId: FAMILY, key: note.key });
      yield* h.service.history({ projectId: FAMILY, key: note.key });
      yield* h.service.list({ projectId: FAMILY, scope: "thread", threadId: T1 });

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

        const entry = yield* h.service.resolveArtifactTarget(
          FAMILY,
          "trips/florida/trip-companion",
        );
        expect([entry.artifactPath, entry.filePath, entry.isSite, entry.mimeType]).toEqual([
          "trips/florida/trip-companion",
          "trips/florida/trip-companion/index.html",
          true,
          "text/html",
        ]);
        const asset = yield* h.service.resolveArtifactTarget(
          FAMILY,
          "trips/florida/trip-companion/assets/map.png",
        );
        expect([asset.artifactPath, asset.mimeType, asset.sizeBytes]).toEqual([
          "trips/florida/trip-companion",
          "image/png",
          PNG.length,
        ]);
        const bytes = yield* h.service.readArtifactFileBytes(
          FAMILY,
          "trips/florida/trip-companion/assets/map.png",
        );
        expect(Buffer.from(bytes).equals(Buffer.from(PNG))).toBe(true);
        expect(
          yield* codeOf(
            h.service.resolveArtifactTarget(FAMILY, "trips/florida/trip-companion/missing.js"),
          ),
        ).toBe("not_found");
        expect(yield* codeOf(h.service.resolveArtifactTarget(FAMILY, "../family/x"))).toBe(
          "invalid_path",
        );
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
        assert(v1.revision !== null && v2.revision !== null);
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
          revision: gone.revision!,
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
      assert(v1.revision !== null);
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

it.effect(
  "attaches to threads, pages through every artifact, and filters by title, path, and description",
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
            scope: "project",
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
        expect(
          yield* codeOf(
            h.service.list({ projectId: FAMILY, scope: "project", cursor: "not-a-cursor!" }),
          ),
        ).toBe("invalid_input");

        const query = (text: string) =>
          h.service
            .list({ projectId: FAMILY, scope: "project", query: text })
            .pipe(Effect.map((result) => h.paths(result.items)));
        expect(yield* query("alpha")).toEqual(["a/one.md"]);
        expect(yield* query("DELTA page")).toEqual(["c/six.html"]);
        expect(yield* query("grocery list")).toEqual(["b/four.txt"]);
        expect(yield* query("c/")).toEqual(["c/five.md", "c/six.html"]);
        expect(
          h.paths(
            (yield* h.service.list({ projectId: FAMILY, scope: "project", kind: "markdown" }))
              .items,
          ),
        ).toEqual(["a/one.md", "a/two.md", "c/five.md", "seven.md"]);
        expect(
          h.paths(
            (yield* h.service.list({ projectId: FAMILY, scope: "project", folder: "b" })).items,
          ),
        ).toEqual(["b/four.txt", "b/three.json"]);

        yield* h.service.attach({
          projectId: FAMILY,
          threadId: T1,
          key: made[0]!.key,
          actor: PATRICK,
        });
        const attached = yield* h.service.attach({
          projectId: FAMILY,
          threadId: T1,
          key: made[4]!.key,
          actor: PATRICK,
        });
        expect([attached.attachedToThread, attached.attachedThreadIds]).toEqual([true, [T1]]);
        const thread = yield* h.threadList(T1);
        expect(h.paths(thread.items)).toEqual(["a/one.md", "c/five.md"]);
        assert(thread.items.every((item) => item.attachedToThread));
        expect(thread.missingAttachments).toEqual([]);
        const inProject = yield* h.service.list({
          projectId: FAMILY,
          scope: "project",
          threadId: T1,
          folder: "c",
        });
        expect(inProject.items.map((item) => [item.path, item.attachedToThread])).toEqual([
          ["c/five.md", true],
          ["c/six.html", false],
        ]);
        expect(yield* codeOf(h.service.list({ projectId: FAMILY, scope: "thread" }))).toBe(
          "invalid_input",
        );

        expect(
          yield* h.service.detach({ projectId: FAMILY, threadId: T1, key: made[0]!.key }),
        ).toEqual({ detached: true });
        expect(
          yield* h.service.detach({ projectId: FAMILY, threadId: T1, key: made[0]!.key }),
        ).toEqual({ detached: false });
        expect(h.paths((yield* h.threadList(T1)).items)).toEqual(["c/five.md"]);
      }),
    ),
);

it.effect("moves a file, a site, and a folder, and every attachment follows", () =>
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
      for (const item of [packing, day1, companion]) {
        yield* h.service.attach({ projectId: FAMILY, threadId: T1, key: item.key, actor: PATRICK });
      }
      yield* h.service.attach({ projectId: FAMILY, threadId: T2, key: day1.key, actor: LEE });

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
      const thread = yield* h.threadList(T1);
      expect(thread.items.map((item) => [item.key, item.path])).toEqual([
        [day1.key, "archive/florida-2026/notes/day1.md"],
        [packing.key, "archive/florida-2026/packing.md"],
        [companion.key, "archive/florida-2026/trip-companion"],
      ]);
      expect(thread.missingAttachments).toEqual([]);
      expect(h.paths((yield* h.threadList(T2)).items)).toEqual([
        "archive/florida-2026/notes/day1.md",
      ]);
      expect(yield* h.fs.exists(h.onDisk("family", "archive/florida-2026/notes/scratch.md"))).toBe(
        true,
      );
      expect(yield* h.fs.exists(h.onDisk("family", "trips/florida"))).toBe(false);
      expect(yield* h.gitText("family", ["status", "--porcelain"])).toBe(
        "?? archive/florida-2026/notes/scratch.md",
      );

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
      expect(h.paths((yield* h.threadList(T1)).items)).toEqual([
        "archive/florida-2026/notes/day1.md",
        "packing.md",
        "sites/companion",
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

it.effect("never retargets a link when a moved artifact's old path is reused", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const original = yield* h.create("trips/florida.md", "# Original");
      yield* h.service.attach({
        projectId: FAMILY,
        threadId: T1,
        key: original.key,
        actor: PATRICK,
      });
      yield* h.service.move({
        projectId: FAMILY,
        key: original.key,
        toPath: "archive/florida.md",
        actor: LEE,
      });
      const replacement = yield* h.create("trips/florida.md", "# Replacement");
      expect(replacement.artifactId).not.toBe(original.artifactId);

      const thread = yield* h.threadList(T1);
      expect(thread.items.map((item) => [item.artifactId, item.path, item.title])).toEqual([
        [original.artifactId, "archive/florida.md", "Original"],
      ]);
      expect((yield* h.service.get({ projectId: FAMILY, key: original.key })).content).toBe(
        "# Original",
      );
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
      yield* h.service.attach({
        projectId: FAMILY,
        threadId: T1,
        key: original.key,
        actor: PATRICK,
      });
      const deleted = yield* h.service.delete({ projectId: FAMILY, key: original.key, actor: LEE });
      expect(deleted).toEqual({
        deletedPath: "trips/florida.md",
        artifactId: original.artifactId,
        detachedThreadIds: [T1],
      });
      expect(
        (yield* h.service.history({ projectId: FAMILY, key: "path:trips/florida.md" }))[0]?.message,
      ).toBe("Delete trips/florida.md");

      const replacement = yield* h.create("trips/florida.md", "# Replacement");
      expect(replacement.artifactId).not.toBe(original.artifactId);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: original.key }))).toBe(
        "not_found",
      );
      expect(
        yield* codeOf(
          h.service.attach({ projectId: FAMILY, threadId: T1, key: original.key, actor: PATRICK }),
        ),
      ).toBe("not_found");
      expect(yield* h.threadList(T1)).toMatchObject({ items: [], missingAttachments: [] });
    }),
  ),
);

it.effect("reports artifacts lost out of band as missing, and relinks only when asked", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      const florida = yield* h.create("trips/florida.md", "# Florida");
      yield* h.service.attach({
        projectId: FAMILY,
        threadId: T1,
        key: florida.key,
        actor: PATRICK,
      });
      yield* h.fs.makeDirectory(h.onDisk("family", "elsewhere"));
      yield* h.fs.rename(
        h.onDisk("family", "trips/florida.md"),
        h.onDisk("family", "elsewhere/florida.md"),
      );

      const lost = yield* h.threadList(T1);
      expect(lost.items).toEqual([]);
      expect(lost.missingAttachments).toMatchObject([
        {
          artifactId: florida.artifactId,
          threadId: T1,
          projectId: FAMILY,
          lastKnownPath: "trips/florida.md",
          reason: "missing_on_disk",
        },
      ]);
      const stray = (yield* h.listAll()).items.find((item) => item.path === "elsewhere/florida.md");
      expect([stray?.key, stray?.artifactId]).toEqual(["path:elsewhere/florida.md", null]);
      expect(yield* codeOf(h.service.get({ projectId: FAMILY, key: florida.key }))).toBe(
        "not_found",
      );

      const relinked = yield* h.service.relink({
        projectId: FAMILY,
        threadId: T1,
        fromArtifactId: florida.artifactId!,
        toKey: "path:elsewhere/florida.md",
        actor: LEE,
      });
      assert(relinked.artifactId !== null);
      expect(relinked.artifactId).not.toBe(florida.artifactId);
      expect(relinked.attachedToThread).toBe(true);
      const healed = yield* h.threadList(T1);
      expect(healed.items.map((item) => [item.artifactId, item.path])).toEqual([
        [relinked.artifactId, "elsewhere/florida.md"],
      ]);
      expect(healed.missingAttachments).toEqual([]);
      expect(
        yield* codeOf(
          h.service.relink({
            projectId: FAMILY,
            threadId: T1,
            fromArtifactId: florida.artifactId!,
            toKey: relinked.key,
            actor: LEE,
          }),
        ),
      ).toBe("not_found");

      const doomed = yield* h.create("doomed.md", "# Doomed");
      yield* h.service.attach({ projectId: FAMILY, threadId: T2, key: doomed.key, actor: LEE });
      yield* h.fs.remove(h.onDisk("family", "doomed.md"));
      expect(
        (yield* h.threadList(T2)).missingAttachments.map((item) => item.lastKnownPath),
      ).toEqual(["doomed.md"]);
      expect(
        yield* h.service.detach({ projectId: FAMILY, threadId: T2, key: doomed.artifactId! }),
      ).toEqual({ detached: true });
      expect(yield* h.threadList(T2)).toMatchObject({ items: [], missingAttachments: [] });
    }),
  ),
);

it.effect("tracks an out-of-band file with a fresh id when it is attached", () =>
  withService(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.create("seed.md", "# Seed");
      yield* h.writeOutOfBand("inbox/note.md", "# Inbox note");
      const attached = yield* h.service.attach({
        projectId: FAMILY,
        threadId: T1,
        key: "path:inbox/note.md",
        actor: PATRICK,
      });
      assert(attached.artifactId !== null);
      expect(attached.key).toBe(attached.artifactId);
      expect(attached.revision).not.toBeNull();
      expect(
        (yield* h.service.history({ projectId: FAMILY, key: attached.key })).map(
          (entry) => entry.message,
        ),
      ).toEqual(["Track inbox/note.md"]);
      const meta = JSON.parse(
        yield* h.fs.readFileString(h.onDisk("family", ".t3-artifacts/meta.json")),
      );
      expect(meta.artifacts[attached.artifactId].path).toBe("inbox/note.md");

      yield* h.service.move({
        projectId: FAMILY,
        key: attached.key,
        toPath: "notes/note.md",
        actor: LEE,
      });
      yield* h.create("inbox/note.md", "# New inbox note");
      expect(h.paths((yield* h.threadList(T1)).items)).toEqual(["notes/note.md"]);
      const again = yield* h.service.attach({
        projectId: FAMILY,
        threadId: T1,
        key: attached.key,
        actor: PATRICK,
      });
      expect(again.attachedThreadIds).toEqual([T1]);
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
        expect([photo.path, photo.kind, photo.title, photo.attachedToThread]).toEqual([
          "beach-photo.png",
          "image",
          "Beach photo",
          true,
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
          attachToThread: false,
          actor: PATRICK,
        });
        expect([page.path, page.kind, page.title, page.description, page.attachedToThread]).toEqual(
          ["renders/trip.html", "html", "Rendered Trip", "From html_render", false],
        );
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
        expect(h.paths((yield* h.threadList(T1)).items)).toEqual([
          "beach-photo-2.png",
          "beach-photo.png",
        ]);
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
          .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        const everything = yield* h.service
          .subscribe()
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
        yield* h.service.create({ projectId: WORK, path: "w.md", content: "w", actor: LEE });
        const note = yield* h.create("note.md", "# Note", { attachToThreadId: T1 });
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
        ).toEqual(["changed:created", "changed:attached", "present", "changed:deleted"]);
        assert(events.every((event) => event.projectId === FAMILY));
        expect(events[1]).toMatchObject({ artifactKey: note.key, threadId: T1, path: "note.md" });
        expect((yield* Fiber.join(everything)).map((event) => event.projectId)).toEqual([
          WORK,
          FAMILY,
        ]);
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
          target: yield* codeOf(h.service.resolveArtifactTarget(FAMILY, relativePath)),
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
      yield* h.fs.symlink("secret.md", h.onDisk("family", "notes/link.md"));
      const linkRev = yield* commitByHand(["notes/link.md"]);
      yield* h.fs.remove(h.onDisk("family", "notes/link.md"));
      const link = yield* h.create("notes/link.md", "regular now");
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
