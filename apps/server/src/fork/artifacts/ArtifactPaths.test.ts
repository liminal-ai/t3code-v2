import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  artifactProjectDir,
  assertContainedNoSymlinkEscape,
  deriveTitle,
  findSiteAncestor,
  humanizeName,
  inferArtifactKind,
  inferMimeType,
  normalizeArtifactRelativePath,
  safeProjectSegment,
  scanProjectArtifacts,
} from "./ArtifactPaths.ts";

const normalized = (raw: string) => {
  const result = normalizeArtifactRelativePath(raw);
  return result.ok ? result.path : null;
};

describe("normalizeArtifactRelativePath", () => {
  it("keeps nested relative paths and tidies redundant slashes", () => {
    expect(normalized("trips/florida/packing-checklist.md")).toBe(
      "trips/florida/packing-checklist.md",
    );
    expect(normalized("trips//florida/trip-companion/")).toBe("trips/florida/trip-companion");
    expect(normalized(".hidden/notes.md")).toBe(".hidden/notes.md");
    expect(normalized("été/résumé #2.md")).toBe("été/résumé #2.md");
  });

  it("refuses every way out of the project", () => {
    for (const raw of [
      "",
      "/",
      "/etc/passwd",
      "a\\b.md",
      "..\\evil",
      "C:/Windows",
      "c:evil",
      "../escape.md",
      "a/../../b",
      "./a.md",
      "a/./b",
      "a/..",
    ]) {
      expect(normalized(raw), raw).toBeNull();
    }
  });

  it("refuses control characters, NUL, and names Windows cannot hold", () => {
    for (const raw of ["a\u0000b", "a\nb.md", "tab\there", "del\u007f", "dot.", "space ", "a /b"]) {
      expect(normalized(raw), JSON.stringify(raw)).toBeNull();
    }
    expect(normalized(`${"x".repeat(256)}.md`)).toBeNull();
  });

  it("refuses the reserved .git and .t3-artifacts folders at any depth, in any case", () => {
    for (const raw of [
      ".git",
      ".git/config",
      "a/.git/hooks/x",
      ".GIT/HEAD",
      ".t3-artifacts/meta.json",
      "a/.T3-Artifacts",
    ]) {
      expect(normalized(raw), raw).toBeNull();
    }
    expect(normalized(".gitignore")).toBe(".gitignore");
    expect(normalized("x.git/y")).toBe("x.git/y");
  });
});

const UUID = "6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b";

describe("safeProjectSegment", () => {
  it("keeps plain ids as they are, so existing libraries stay in their folders", () => {
    for (const id of ["family", "proj_1.2-x", UUID, "x".repeat(255)]) {
      expect(safeProjectSegment(id)).toBe(id);
    }
  });

  it("percent-encodes every other byte, so mcp:<uuid> ids get a folder", () => {
    expect(safeProjectSegment(`mcp:${UUID}`)).toBe(`mcp%3A${UUID}`);
    const hash = "ab".repeat(32);
    expect(safeProjectSegment(`mcp:launch:${hash}`)).toBe(`mcp%3Alaunch%3A${hash}`);
    expect(safeProjectSegment("100%")).toBe("100%25");
    expect(safeProjectSegment("é")).toBe("%C3%A9");
  });

  it("never gives two ids the same folder, and adds no case-insensitive clash of its own", () => {
    const ids = [
      `mcp:${UUID}`,
      `mcp_${UUID}`,
      `mcp-${UUID}`,
      `mcp%3A${UUID}`,
      `mcp%3a${UUID}`,
      `mcp%253A${UUID}`,
    ];
    const segments = ids.map((id) => safeProjectSegment(id));
    expect(segments).not.toContain(null);
    expect(new Set(segments).size).toBe(ids.length);
    // Ids that differ only in ASCII case clash on a case-insensitive disk, as plain ids always have.
    const lower = (values: ReadonlyArray<string | null>) =>
      new Set(values.map((value) => value?.toLowerCase())).size;
    expect(lower(segments)).toBe(lower(ids));
    expect(lower(segments)).toBe(ids.length - 1);
    expect(lower([safeProjectSegment("É"), safeProjectSegment("é")])).toBe(2);
  });

  it("refuses ids whose folder name would pass 255 bytes", () => {
    expect(safeProjectSegment("x".repeat(256))).toBeNull();
    expect(safeProjectSegment(":".repeat(85))).toBe("%3A".repeat(85));
    expect(safeProjectSegment(":".repeat(86))).toBeNull();
  });

  it("refuses empty ids, dot ids, separators, whitespace, and control characters", () => {
    for (const id of [
      "",
      ".",
      "..",
      "a/b",
      "a\\b",
      "a\u0000b",
      "with space",
      "../x",
      "\t",
      "\n",
      "a\u007fb",
    ]) {
      expect(safeProjectSegment(id), JSON.stringify(id)).toBeNull();
    }
  });
});

describe("artifactProjectDir", () => {
  const dirOf = (projectId: string) =>
    artifactProjectDir("/srv/t3/artifacts", projectId).pipe(Effect.provide(NodeServices.layer));

  it.effect("puts an mcp:<uuid> project in its encoded folder and a uuid project in its own", () =>
    Effect.gen(function* () {
      expect(yield* dirOf(`mcp:${UUID}`)).toBe(`/srv/t3/artifacts/projects/mcp%3A${UUID}`);
      expect(yield* dirOf(UUID)).toBe(`/srv/t3/artifacts/projects/${UUID}`);
      const refused = yield* dirOf("../escape").pipe(Effect.flip);
      expect(refused).toMatchObject({ code: "invalid_input" });
    }),
  );
});

describe("kinds, MIME types, and titles", () => {
  it("infers each kind from the extension", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["a.md", "markdown", "text/markdown"],
      ["a.MDX", "markdown", "text/markdown"],
      ["a.html", "html", "text/html"],
      ["a.htm", "html", "text/html"],
      ["a.png", "image", "image/png"],
      ["a.jpeg", "image", "image/jpeg"],
      ["a.svg", "image", "image/svg+xml"],
      ["a.avif", "image", "image/avif"],
      ["a.ico", "image", "image/x-icon"],
      ["a.pdf", "pdf", "application/pdf"],
      ["a.csv", "csv", "text/csv"],
      ["a.tsv", "csv", "text/tab-separated-values"],
      ["a.json", "json", "application/json"],
      ["a.txt", "text", "text/plain"],
      ["a.yaml", "text", "application/yaml"],
      ["a.toml", "text", "application/toml"],
      ["a.xml", "text", "application/xml"],
      ["a.bin", "binary", "application/octet-stream"],
      ["Makefile", "binary", "application/octet-stream"],
    ];
    for (const [path, kind, mime] of cases) {
      expect([path, inferArtifactKind(path), inferMimeType(path)]).toEqual([path, kind, mime]);
    }
    expect(inferMimeType("site/fonts/x.woff2")).toBe("font/woff2");
  });

  it("prefers the stored title, then the content, then the humanized name", () => {
    expect(
      deriveTitle({ explicit: "Stored", kind: "markdown", path: "a.md", head: "# Heading" }),
    ).toBe("Stored");
    expect(
      deriveTitle({
        explicit: undefined,
        kind: "markdown",
        path: "a.md",
        head: "intro\n# Packing List\nbody",
      }),
    ).toBe("Packing List");
    expect(
      deriveTitle({
        explicit: undefined,
        kind: "html",
        path: "a.html",
        head: "<head><title>\n Tom &amp; Jerry \n</title></head>",
      }),
    ).toBe("Tom & Jerry");
    expect(
      deriveTitle({
        explicit: "  ",
        kind: "markdown",
        path: "trips/packing-checklist.md",
        head: "no heading",
      }),
    ).toBe("Packing Checklist");
    expect(
      deriveTitle({
        explicit: undefined,
        kind: "site",
        path: "trips/trip-companion",
        head: "<p>x</p>",
      }),
    ).toBe("Trip Companion");
    expect(humanizeName("my_notes-v2.final.md")).toBe("My Notes V2.final");
  });
});

it.layer(NodeServices.layer)("project scanning and containment", (it) => {
  const write = (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    root: string,
    file: string,
    text = "x",
  ) =>
    Effect.gen(function* () {
      const absolute = path.join(root, ...file.split("/"));
      yield* fs.makeDirectory(path.dirname(absolute), { recursive: true });
      yield* fs.writeFileString(absolute, text);
    });

  it.effect("treats a folder holding index.html as one site and hides its supporting files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-scan-" });
      for (const file of [
        "index.html",
        "notes/readme.md",
        "trips/florida/packing-checklist.md",
        "trips/florida/trip-companion/index.html",
        "trips/florida/trip-companion/app.js",
        "trips/florida/trip-companion/styles.css",
        "trips/florida/trip-companion/stops.json",
        "trips/florida/trip-companion/assets/map.png",
        "trips/florida/trip-companion/inner/index.html",
        ".git/config",
        ".t3-artifacts/meta.json",
        "docs/index.html/not-a-site.md",
      ]) {
        yield* write(fs, path, root, file);
      }
      yield* fs.symlink(path.join(root, "notes/readme.md"), path.join(root, "link.md"));

      const found = yield* scanProjectArtifacts(root);
      expect(found.map((item) => [item.path, item.kind])).toEqual([
        ["docs/index.html/not-a-site.md", "markdown"],
        ["index.html", "html"],
        ["notes/readme.md", "markdown"],
        ["trips/florida/packing-checklist.md", "markdown"],
        ["trips/florida/trip-companion", "site"],
      ]);
      const site = found.find((item) => item.kind === "site");
      expect(site?.siteFiles?.map((file) => file.relativePath)).toEqual([
        "app.js",
        "assets/map.png",
        "index.html",
        "inner/index.html",
        "stops.json",
        "styles.css",
      ]);
      expect(site?.sizeBytes).toBe(6);
      expect(yield* scanProjectArtifacts(path.join(root, "missing"))).toEqual([]);

      const ancestor = yield* findSiteAncestor(root, "trips/florida/trip-companion/assets/map.png");
      expect(Option.getOrUndefined(ancestor)).toBe("trips/florida/trip-companion");
      expect(
        Option.isNone(yield* findSiteAncestor(root, "trips/florida/packing-checklist.md")),
      ).toBe(true);
    }),
  );

  it.effect("refuses symlinks that leave the project, and every symlink on a write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-root-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifact-outside-" });
      yield* write(fs, path, root, "inside/real.md");
      yield* write(fs, path, outside, "secret.md");
      yield* fs.symlink(outside, path.join(root, "escape"));
      yield* fs.symlink(path.join(root, "inside"), path.join(root, "alias"));

      const codeOf = (target: string, forWrite: boolean) =>
        assertContainedNoSymlinkEscape(root, target, { forWrite }).pipe(
          Effect.match({ onFailure: (error) => error.code, onSuccess: () => "ok" }),
        );

      expect(yield* codeOf(path.join(root, "inside/real.md"), false)).toBe("ok");
      expect(yield* codeOf(path.join(root, "inside/new/file.md"), true)).toBe("ok");
      expect(yield* codeOf(path.join(root, "escape/secret.md"), false)).toBe("invalid_path");
      expect(yield* codeOf(path.join(root, "alias/real.md"), false)).toBe("ok");
      expect(yield* codeOf(path.join(root, "alias/real.md"), true)).toBe("invalid_path");
      expect(yield* codeOf(path.join(root, "alias"), true)).toBe("invalid_path");
      expect(yield* codeOf(path.join(root, "..", "elsewhere.md"), false)).toBe("invalid_path");

      yield* write(fs, path, root, ".git/config");
      yield* write(fs, path, root, ".t3-artifacts/meta.json");
      yield* fs.symlink("../.git", path.join(root, "inside", "g"));
      yield* fs.symlink("../.t3-artifacts/meta.json", path.join(root, "inside", "m.json"));
      yield* fs.symlink("..", path.join(root, "inside", "up"));
      for (const target of ["inside/g/config", "inside/m.json", "inside/up/inside/real.md"]) {
        expect({ target, code: yield* codeOf(path.join(root, target), false) }).toEqual({
          target,
          code: "invalid_path",
        });
      }

      const found = yield* scanProjectArtifacts(root);
      assert(
        found.every((item) => !item.path.startsWith("escape") && !item.path.startsWith("alias")),
      );
    }),
  );
});
