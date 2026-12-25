import { assert, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ArtifactGit from "./ArtifactGit.ts";
import { LEE, PATRICK, makeGhMock } from "./Artifacts.testkit.ts";

const decoder = new TextDecoder();
const pathLog = (history: ReadonlyArray<ArtifactGit.ArtifactCommit>, path: string) =>
  ArtifactGit.artifactCommits(history, { artifactId: null, path });
const gh = makeGhMock();

const gitLayer = ArtifactGit.layer({ allowLocalRemotes: true }).pipe(
  Layer.provide(Layer.merge(gh.layer, NodeServices.layer)),
);

const layer = Layer.mergeAll(gitLayer, gh.layer, NodeServices.layer);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* ArtifactGit.ArtifactGit;
  const runner = yield* ArtifactGit.ArtifactCommandRunner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-git-" });
  const write = (dir: string, file: string, text: string) =>
    Effect.gen(function* () {
      const absolute = path.join(dir, ...file.split("/"));
      yield* fs.makeDirectory(path.dirname(absolute), { recursive: true });
      yield* fs.writeFileString(absolute, text);
    });
  const read = (dir: string, file: string) => fs.readFileString(path.join(dir, ...file.split("/")));
  const gitText = (dir: string, args: ReadonlyArray<string>) =>
    runner
      .run({ command: "git", args, cwd: dir })
      .pipe(Effect.map((result) => decoder.decode(result.stdout).trim()));
  const project = (name: string) =>
    Effect.gen(function* () {
      const dir = path.join(root, name);
      yield* git.ensureRepo(dir);
      return dir;
    });
  return { fs, path, git, root, write, read, gitText, project };
});

const codeOf = <A>(effect: Effect.Effect<A, { readonly code: string }>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "ok" }));

it.layer(layer)("ArtifactGit", (it) => {
  it.effect("commits with the actor as author, and commits nothing when nothing changed", () =>
    Effect.gen(function* () {
      const { git, write, gitText, project } = yield* setup;
      const dir = yield* project("commits");
      yield* git.ensureRepo(dir);
      expect(yield* git.hasCommits(dir)).toBe(false);
      expect(yield* gitText(dir, ["symbolic-ref", "--short", "HEAD"])).toBe("main");

      yield* write(dir, "notes/a.md", "# One");
      const first = yield* git.commit({
        projectDir: dir,
        paths: ["notes/a.md"],
        message: "Create notes/a.md",
        actor: PATRICK,
      });
      assert(first !== null);
      expect(
        yield* git.commit({
          projectDir: dir,
          paths: ["notes/a.md"],
          message: "Again",
          actor: PATRICK,
        }),
      ).toBeNull();

      yield* write(dir, "notes/b.md", "untouched");
      yield* write(dir, "notes/a.md", "# Two");
      const second = yield* git.commit({
        projectDir: dir,
        paths: ["notes/a.md"],
        message: "Update notes/a.md",
        actor: LEE,
      });
      expect(yield* gitText(dir, ["status", "--porcelain"])).toBe("?? notes/b.md");

      const history = pathLog(yield* git.readHistory(dir), "notes/a.md");
      expect(history.map((entry) => [entry.sha, entry.authorName, entry.message])).toEqual([
        [second, "Lee", "Update notes/a.md"],
        [first, "Patrick", "Create notes/a.md"],
      ]);
      expect(history[0]?.shortSha).toBe(second?.slice(0, history[0]?.shortSha.length));
      expect(yield* gitText(dir, ["log", "-1", "--format=%B"])).toContain("T3-Actor: user:Lee");
      expect(pathLog(yield* git.readHistory(dir), "notes/b.md")).toEqual([]);
      expect(yield* git.uncommittedPaths(dir)).toEqual(["notes/b.md"]);
      expect(yield* git.uncommittedPaths(dir, ["notes/a.md"])).toEqual([]);
    }),
  );

  it.effect("names each artifact in a trailer and reads every commit's ids and files", () =>
    Effect.gen(function* () {
      const { git, write, gitText, project } = yield* setup;
      const dir = yield* project("trailers");
      yield* write(dir, "a.md", "a");
      yield* write(dir, "site/index.html", "s");
      const both = yield* git.commit({
        projectDir: dir,
        paths: ["a.md", "site"],
        message: "Create both",
        actor: { ...PATRICK, threadId: ThreadId.make("thread-a") },
        artifactIds: ["art_b", "art_a", "art_b"],
      });
      expect(yield* gitText(dir, ["log", "-1", "--format=%(trailers)"])).toBe(
        [
          "T3-Actor: agent:Patrick",
          "T3-Thread: thread-a",
          "T3-Artifact-Id: art_a",
          "T3-Artifact-Id: art_b",
        ].join("\n"),
      );
      yield* write(dir, "a.md", "by hand");
      yield* gitText(dir, ["add", "a.md"]);
      yield* gitText(dir, [
        "-c",
        "user.name=Hand",
        "-c",
        "user.email=h@x",
        "commit",
        "-qm",
        "hand",
      ]);
      const history = yield* git.readHistory(dir);
      expect(history.map((commit) => [commit.message, commit.artifactIds, commit.files])).toEqual([
        ["hand", [], ["a.md"]],
        ["Create both", ["art_a", "art_b"], ["a.md", "site/index.html"]],
      ]);
      expect(history[1]?.sha).toBe(both);

      yield* write(dir, "site/new.js", "n");
      yield* write(dir, "site/index.html", "changed");
      expect((yield* git.uncommittedPaths(dir, ["site"])).toSorted()).toEqual([
        "site/index.html",
        "site/new.js",
      ]);
      expect(yield* git.uncommittedPaths(dir, ["a.md"])).toEqual([]);
    }),
  );

  it.effect("gives a tracked artifact only its own commits and later hand edits at its path", () =>
    Effect.gen(function* () {
      const { git, write, gitText, project } = yield* setup;
      const dir = yield* project("ownership");
      const step = (paths: ReadonlyArray<string>, message: string, artifactIds: Array<string>) =>
        git.commit({ projectDir: dir, paths, message, actor: PATRICK, artifactIds });
      yield* write(dir, "x.md", "old occupant");
      yield* step(["x.md"], "old occupant", ["art_old"]);
      yield* gitText(dir, ["rm", "-q", "x.md"]);
      yield* step(["x.md"], "delete old", ["art_old"]);
      yield* write(dir, "x.md", "a");
      yield* step(["x.md"], "create a", ["art_a"]);
      yield* write(dir, "x.md", "hand edit");
      yield* gitText(dir, ["add", "x.md"]);
      yield* gitText(dir, [
        "-c",
        "user.name=Hand",
        "-c",
        "user.email=h@x",
        "commit",
        "-qm",
        "hand",
      ]);
      yield* gitText(dir, ["mv", "x.md", "y.md"]);
      yield* step(["x.md", "y.md"], "move a", ["art_a"]);
      yield* write(dir, "x.md", "b");
      yield* step(["x.md"], "create b", ["art_b"]);
      yield* gitText(dir, ["mv", "x.md", "z.md"]);
      yield* step(["x.md", "z.md"], "move b", ["art_b"]);
      yield* gitText(dir, ["mv", "y.md", "x.md"]);
      yield* step(["x.md", "y.md"], "move a back", ["art_a"]);

      const history = yield* git.readHistory(dir);
      const messages = (artifactId: string | null, path: string) =>
        ArtifactGit.artifactCommits(history, { artifactId, path }).map((commit) => commit.message);
      expect(messages("art_a", "x.md")).toEqual(["move a back", "move a", "hand", "create a"]);
      expect(messages("art_b", "z.md")).toEqual(["move b", "create b"]);
      expect(messages(null, "x.md")).toEqual([
        "move a back",
        "move b",
        "create b",
        "move a",
        "hand",
        "create a",
        "delete old",
        "old occupant",
      ]);
    }),
  );

  it.effect("reads files and folders at a revision and refuses anything but a commit id", () =>
    Effect.gen(function* () {
      const { git, write, project } = yield* setup;
      const dir = yield* project("revisions");
      yield* write(dir, "site/index.html", "v1");
      yield* write(dir, "site/a.js", "a");
      const v1 = yield* git.commit({
        projectDir: dir,
        paths: ["site"],
        message: "v1",
        actor: PATRICK,
      });
      yield* write(dir, "site/index.html", "v2");
      yield* git.commit({ projectDir: dir, paths: ["site"], message: "v2", actor: PATRICK });
      assert(v1 !== null);

      expect(decoder.decode(yield* git.readFileAtRevision(dir, "site/index.html", v1))).toBe("v1");
      expect(
        decoder.decode(yield* git.readFileAtRevision(dir, "site/index.html", v1.slice(0, 7))),
      ).toBe("v1");
      expect(yield* git.listFilesAtRevision(dir, "site", v1)).toEqual([
        { relativePath: "a.js", sizeBytes: 1 },
        { relativePath: "index.html", sizeBytes: 2 },
      ]);
      for (const rev of ["HEAD", "main", "--all", "abc", "ZZZZZZZ", `${v1}^`, "-n1"]) {
        expect(yield* codeOf(git.readFileAtRevision(dir, "site/index.html", rev)), rev).toBe(
          "invalid_input",
        );
      }
      expect(yield* codeOf(git.readFileAtRevision(dir, "site/index.html", "0000000"))).toBe(
        "not_found",
      );
      expect(yield* codeOf(git.readFileAtRevision(dir, "site/missing.js", v1))).toBe("not_found");
    }),
  );

  it.effect("restores a file in a new commit and keeps the newer version in history", () =>
    Effect.gen(function* () {
      const { git, write, read, project } = yield* setup;
      const dir = yield* project("restore-file");
      yield* write(dir, "a.md", "first");
      const v1 = yield* git.commit({
        projectDir: dir,
        paths: ["a.md"],
        message: "v1",
        actor: PATRICK,
      });
      yield* write(dir, "a.md", "second");
      const v2 = yield* git.commit({
        projectDir: dir,
        paths: ["a.md"],
        message: "v2",
        actor: PATRICK,
      });
      assert(v1 !== null && v2 !== null);

      const restored = yield* git.restoreFromRevision({
        projectDir: dir,
        sourcePath: "a.md",
        targetPath: "a.md",
        isSite: false,
        rev: v1,
        actor: LEE,
      });
      expect(yield* read(dir, "a.md")).toBe("first");
      const history = pathLog(yield* git.readHistory(dir), "a.md");
      expect(history.map((entry) => entry.sha)).toEqual([restored, v2, v1]);
      expect(history[0]?.message).toBe(`Restore a.md from ${v1.slice(0, 7)}`);
      expect(history[0]?.authorName).toBe("Lee");
      expect(decoder.decode(yield* git.readFileAtRevision(dir, "a.md", v2))).toBe("second");

      yield* git.restoreFromRevision({
        projectDir: dir,
        sourcePath: "a.md",
        targetPath: "moved/b.md",
        isSite: false,
        rev: v2,
        actor: LEE,
        artifactIds: ["art_a"],
      });
      expect(yield* read(dir, "moved/b.md")).toBe("second");
      expect((yield* git.readHistory(dir))[0]).toMatchObject({
        message: `Restore moved/b.md from ${v2.slice(0, 7)}`,
        artifactIds: ["art_a"],
        files: ["moved/b.md"],
      });
    }),
  );

  it.effect("restores a whole site, dropping files the old version did not have", () =>
    Effect.gen(function* () {
      const { fs, path, git, write, read, project } = yield* setup;
      const dir = yield* project("restore-site");
      yield* write(dir, "trip/index.html", "v1");
      yield* write(dir, "trip/a.js", "a");
      const v1 = yield* git.commit({
        projectDir: dir,
        paths: ["trip"],
        message: "v1",
        actor: PATRICK,
      });
      yield* fs.remove(path.join(dir, "trip", "a.js"));
      yield* write(dir, "trip/index.html", "v2");
      yield* write(dir, "trip/b.js", "b");
      yield* git.commit({ projectDir: dir, paths: ["trip"], message: "v2", actor: PATRICK });
      yield* write(dir, "trip/stray.tmp", "untracked");
      assert(v1 !== null);

      yield* git.restoreFromRevision({
        projectDir: dir,
        sourcePath: "trip",
        targetPath: "trip",
        isSite: true,
        rev: v1,
        actor: LEE,
      });
      expect((yield* fs.readDirectory(path.join(dir, "trip"))).toSorted()).toEqual([
        "a.js",
        "index.html",
      ]);
      expect(yield* read(dir, "trip/index.html")).toBe("v1");
      const log = pathLog(yield* git.readHistory(dir), "trip");
      expect(log.map((entry) => entry.message)).toEqual([
        `Restore trip from ${v1.slice(0, 7)}`,
        "Snapshot uncommitted edits to trip before restore",
        "v2",
        "v1",
      ]);
      expect(
        decoder.decode(yield* git.readFileAtRevision(dir, "trip/stray.tmp", log[1]?.sha ?? "")),
      ).toBe("untracked");
      expect(
        yield* codeOf(
          git.restoreFromRevision({
            projectDir: dir,
            sourcePath: "nope",
            targetPath: "nope",
            isSite: true,
            rev: v1,
            actor: LEE,
          }),
        ),
      ).toBe("not_found");
    }),
  );

  it.effect("keeps every file a site's .gitignore or a configured excludes file would skip", () =>
    Effect.gen(function* () {
      const { path, root, git, write, gitText, project } = yield* setup;
      const dir = yield* project("ignored");
      yield* write(root, "excludes", "*.log\n");
      yield* gitText(dir, ["config", "core.excludesFile", path.join(root, "excludes")]);
      yield* write(dir, "site/index.html", "v1");
      yield* write(dir, "site/.gitignore", "data.json\nbuild/\n");
      yield* write(dir, "site/data.json", "{}");
      yield* write(dir, "site/build/out.js", "out");
      yield* write(dir, "site/debug.log", "debug");
      const v1 = yield* git.commit({
        projectDir: dir,
        paths: ["site"],
        message: "v1",
        actor: PATRICK,
      });
      assert(v1 !== null);
      expect((yield* gitText(dir, ["ls-files"])).split("\n")).toEqual([
        "site/.gitignore",
        "site/build/out.js",
        "site/data.json",
        "site/debug.log",
        "site/index.html",
      ]);
      expect(yield* git.uncommittedPaths(dir, ["site"])).toEqual([]);

      yield* write(dir, "site/build/extra.js", "extra");
      yield* write(dir, "site/trace.log", "trace");
      expect((yield* git.uncommittedPaths(dir, ["site"])).toSorted()).toEqual([
        "site/build/extra.js",
        "site/trace.log",
      ]);
      yield* git.restoreFromRevision({
        projectDir: dir,
        sourcePath: "site",
        targetPath: "site",
        isSite: true,
        rev: v1,
        actor: LEE,
      });
      const snapshot = pathLog(yield* git.readHistory(dir), "site")[1];
      expect(snapshot?.message).toBe("Snapshot uncommitted edits to site before restore");
      expect(snapshot?.files.toSorted()).toEqual(["site/build/extra.js", "site/trace.log"]);
    }),
  );

  it.effect("never reads, lists, or restores a symlink committed to history", () =>
    Effect.gen(function* () {
      const { fs, path, git, write, project } = yield* setup;
      const dir = yield* project("symlinks");
      yield* write(dir, "secret.md", "TOP-SECRET");
      yield* write(dir, "site/index.html", "v1");
      yield* fs.symlink("../secret.md", path.join(dir, "site", "leak.md"));
      yield* fs.symlink("secret.md", path.join(dir, "link.md"));
      const v1 = yield* git.commit({
        projectDir: dir,
        paths: ["secret.md", "site", "link.md"],
        message: "v1",
        actor: PATRICK,
      });
      assert(v1 !== null);

      expect(yield* codeOf(git.readFileAtRevision(dir, "link.md", v1))).toBe("invalid_path");
      expect(yield* codeOf(git.readFileAtRevision(dir, "site/leak.md", v1))).toBe("invalid_path");
      expect(yield* codeOf(git.checkFileAtRevision(dir, "site/leak.md", v1))).toBe("invalid_path");
      expect(yield* codeOf(git.checkFileAtRevision(dir, "site/index.html", v1))).toBe("ok");
      expect(yield* codeOf(git.checkFileAtRevision(dir, "site/missing.js", v1))).toBe("not_found");
      expect(yield* codeOf(git.checkFileAtRevision(dir, "site", v1))).toBe("not_found");
      expect(yield* git.listFilesAtRevision(dir, "site", v1)).toEqual([
        { relativePath: "index.html", sizeBytes: 2 },
      ]);

      yield* fs.remove(path.join(dir, "link.md"));
      yield* write(dir, "link.md", "regular");
      yield* git.commit({ projectDir: dir, paths: ["link.md"], message: "v2", actor: PATRICK });
      const restoreFile = git.restoreFromRevision({
        projectDir: dir,
        sourcePath: "link.md",
        targetPath: "link.md",
        isSite: false,
        rev: v1,
        actor: LEE,
      });
      expect(yield* codeOf(restoreFile)).toBe("invalid_path");
      expect((yield* fs.lstat(path.join(dir, "link.md"))).type).toBe("File");

      yield* git.restoreFromRevision({
        projectDir: dir,
        sourcePath: "site",
        targetPath: "site",
        isSite: true,
        rev: v1,
        actor: LEE,
      });
      expect(yield* fs.readDirectory(path.join(dir, "site"))).toEqual(["index.html"]);
    }),
  );

  it.effect("creates GitHub repos only as private, through gh", () =>
    Effect.gen(function* () {
      const { git, write, gitText, project } = yield* setup;
      const dir = yield* project("github");
      yield* write(dir, "a.md", "x");
      yield* git.commit({ projectDir: dir, paths: ["a.md"], message: "first", actor: PATRICK });
      gh.mock.calls.length = 0;
      gh.mock.failure = undefined;

      expect(
        yield* codeOf(
          git.createPrivateGithubRepo({ projectDir: dir, org: "-evil", repoName: "x" }),
        ),
      ).toBe("invalid_input");
      expect(
        yield* codeOf(
          git.createPrivateGithubRepo({ projectDir: dir, org: "liminal", repoName: "../x" }),
        ),
      ).toBe("invalid_input");
      expect(gh.mock.calls).toEqual([]);

      gh.mock.failure = "HTTP 401: Bad credentials";
      expect(
        yield* codeOf(
          git.createPrivateGithubRepo({
            projectDir: dir,
            org: "liminal",
            repoName: "family-artifacts",
          }),
        ),
      ).toBe("remote_error");
      gh.mock.failure = undefined;

      const created = yield* git.createPrivateGithubRepo({
        projectDir: dir,
        org: "liminal",
        repoName: "family-artifacts",
        description: "Family artifacts",
      });
      expect(gh.mock.calls.at(-1)).toEqual([
        "repo",
        "create",
        "liminal/family-artifacts",
        "--private",
        "--source=.",
        "--remote=origin",
        "--push",
        "--description",
        "Family artifacts",
      ]);
      assert(
        gh.mock.calls.every((args) => args.includes("--private") && !args.includes("--public")),
      );
      expect(created.remoteUrl).toBe(yield* gitText(dir, ["remote", "get-url", "origin"]));
      expect(
        yield* codeOf(
          git.createPrivateGithubRepo({ projectDir: dir, org: "liminal", repoName: "again" }),
        ),
      ).toBe("remote_error");
    }),
  );

  it.effect(
    "pushes and pulls through a remote, refuses diverged history, and disconnects cleanly",
    () =>
      Effect.gen(function* () {
        const { path, git, root, write, read, gitText, project } = yield* setup;
        const bare = path.join(root, "remote.git");
        yield* gitText(root, ["init", "-q", "--bare", bare]);

        const laptop = yield* project("laptop");
        yield* git.connectRemote({ projectDir: laptop, remoteUrl: bare, branch: "main" });
        yield* write(laptop, "a.md", "from laptop");
        yield* git.commit({ projectDir: laptop, paths: ["a.md"], message: "laptop 1", actor: LEE });
        yield* git.syncRemote({ projectDir: laptop, branch: "main", direction: "push" });

        const desktop = yield* project("desktop");
        yield* git.connectRemote({ projectDir: desktop, remoteUrl: bare, branch: "main" });
        yield* git.syncRemote({ projectDir: desktop, branch: "main", direction: "pull" });
        expect(yield* read(desktop, "a.md")).toBe("from laptop");

        yield* write(desktop, "a.md", "from desktop");
        yield* git.commit({
          projectDir: desktop,
          paths: ["a.md"],
          message: "desktop 1",
          actor: LEE,
        });
        yield* git.syncRemote({ projectDir: desktop, branch: "main", direction: "both" });
        yield* git.syncRemote({ projectDir: laptop, branch: "main", direction: "pull" });
        expect(yield* read(laptop, "a.md")).toBe("from desktop");

        yield* write(laptop, "a.md", "laptop edit");
        yield* git.commit({ projectDir: laptop, paths: ["a.md"], message: "laptop 2", actor: LEE });
        yield* write(desktop, "a.md", "desktop edit");
        yield* git.commit({
          projectDir: desktop,
          paths: ["a.md"],
          message: "desktop 2",
          actor: LEE,
        });
        yield* git.syncRemote({ projectDir: desktop, branch: "main", direction: "push" });

        const laptopHead = yield* gitText(laptop, ["rev-parse", "HEAD"]);
        expect(
          yield* codeOf(git.syncRemote({ projectDir: laptop, branch: "main", direction: "push" })),
        ).toBe("remote_error");
        expect(
          yield* codeOf(git.syncRemote({ projectDir: laptop, branch: "main", direction: "pull" })),
        ).toBe("remote_error");
        expect(yield* gitText(laptop, ["rev-parse", "HEAD"])).toBe(laptopHead);
        expect(yield* read(laptop, "a.md")).toBe("laptop edit");
        expect(yield* gitText(laptop, ["status", "--porcelain"])).toBe("");

        yield* git.disconnectRemote({ projectDir: laptop });
        expect(yield* gitText(laptop, ["remote"])).toBe("");
        expect(yield* read(laptop, "a.md")).toBe("laptop edit");
        expect(pathLog(yield* git.readHistory(laptop), "a.md").length).toBe(3);
        expect(
          yield* codeOf(git.syncRemote({ projectDir: laptop, branch: "main", direction: "push" })),
        ).toBe("remote_error");
        yield* git.disconnectRemote({ projectDir: laptop });
      }),
  );

  it.effect("accepts only HTTPS and SSH remotes unless local remotes are allowed", () =>
    Effect.gen(function* () {
      for (const url of [
        "https://github.com/liminal/family.git",
        "ssh://git@github.com/liminal/family.git",
        "git@github.com:liminal/family.git",
      ]) {
        expect(ArtifactGit.checkRemoteUrl(url, false), url).toBe(true);
      }
      for (const url of [
        "",
        "-oProxyCommand=touch /tmp/pwned",
        "--upload-pack=evil",
        "ext::sh -c touch% /tmp/pwned",
        "fd::17",
        "file:///tmp/repo",
        "/tmp/repo.git",
        "http://github.com/x/y",
        "https://user:token@github.com/x/y",
        "git@-evil:x/y",
        "git@github.com:-x/y",
        "https://github.com/x y",
      ]) {
        expect(ArtifactGit.checkRemoteUrl(url, false), url).toBe(false);
      }
      expect(ArtifactGit.checkRemoteUrl("/tmp/repo.git", true)).toBe(true);
      expect(ArtifactGit.parseRemoteOwnerRepo("git@github.com:liminal/family.git")).toEqual({
        owner: "liminal",
        repo: "family",
      });
      expect(ArtifactGit.parseRemoteOwnerRepo("https://github.com/liminal/family")).toEqual({
        owner: "liminal",
        repo: "family",
      });

      const { git, project } = yield* setup;
      const dir = yield* project("bad-remote");
      expect(
        yield* codeOf(git.connectRemote({ projectDir: dir, remoteUrl: "ext::sh", branch: "main" })),
      ).toBe("invalid_input");
      expect(
        yield* codeOf(
          git.connectRemote({
            projectDir: dir,
            remoteUrl: "/nonexistent/remote.git",
            branch: "main",
          }),
        ),
      ).toBe("remote_error");
      expect(
        yield* codeOf(
          git.connectRemote({
            projectDir: dir,
            remoteUrl: "https://github.com/x/y.git",
            branch: "-f",
          }),
        ),
      ).toBe("invalid_input");
    }),
  );

  it.effect("runs one mutation per project at a time", () =>
    Effect.gen(function* () {
      const { git, project } = yield* setup;
      const dir = yield* project("lock");
      const other = yield* project("lock-other");
      const order: Array<string> = [];
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        git.withProjectLock(
          dir,
          Effect.gen(function* () {
            order.push("first:start");
            yield* Deferred.succeed(holding, undefined);
            yield* Deferred.await(release);
            order.push("first:end");
          }),
        ),
      );
      yield* Deferred.await(holding);
      const second = yield* Effect.forkChild(
        git.withProjectLock(
          dir,
          Effect.sync(() => order.push("second")),
        ),
      );
      yield* git.withProjectLock(
        other,
        Effect.sync(() => order.push("other project")),
      );
      yield* Effect.yieldNow;
      expect(order).toEqual(["first:start", "other project"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(order).toEqual(["first:start", "other project", "first:end", "second"]);
    }),
  );
});
