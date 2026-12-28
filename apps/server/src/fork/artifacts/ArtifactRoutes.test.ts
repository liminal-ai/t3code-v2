import { assert, describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { ArtifactSummary } from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ArtifactDelivery } from "./ArtifactDelivery.ts";
import { ArtifactGit } from "./ArtifactGit.ts";
import * as ArtifactRoutes from "./ArtifactRoutes.ts";
import { ArtifactService } from "./ArtifactService.ts";
import {
  PATRICK,
  PNG_BYTES,
  SECRET_MARKER,
  TRIP_SITE_FILES,
  layerWithoutBirthtimes,
  makeArtifactStackLayer,
  seedTripLibrary,
  serveForTest,
} from "./Artifacts.testkit.ts";
import { createZipBuffer, extractZipEntries } from "./ArtifactZip.ts";

const FAMILY = ProjectId.make("family");
const DOCUMENT_CSP = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
const WORKSHOP = ProjectId.make("workshop");
const THREAD = ThreadId.make("thread-one");
const OTHER_THREAD = ThreadId.make("thread-two");
const decodeSummary = Schema.decodeUnknownEffect(ArtifactSummary);

const harness = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const { client } = yield* serveForTest(ArtifactRoutes.layer);
  const library = yield* seedTripLibrary(FAMILY);
  const reader = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
  const operator = yield* auth.issueSession({
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  });
  const bearer = (token: string | null) =>
    token === null ? {} : { authorization: `Bearer ${token}` };
  const request = (method: "GET" | "HEAD" | "OPTIONS", url: string, token: string | null = null) =>
    client.execute(HttpClientRequest.make(method)(url, { headers: bearer(token) }));
  const direct = (artifactPath: string, query = "", token: string | null = reader.token) =>
    request("GET", `/api/artifacts/direct/family/${artifactPath}${query}`, token);
  const upload = (query: string, bytes: Uint8Array, token: string | null = operator.token) =>
    client.execute(
      HttpClientRequest.post(`/api/artifacts/upload?${query}`, {
        headers: bearer(token),
        body: HttpBody.uint8Array(bytes, "application/octet-stream"),
      }),
    );
  const grantFor = Effect.fn("grantFor")(function* (artifactPath: string, query = "") {
    const response = yield* direct(artifactPath, query);
    expect(response.status).toBe(302);
    const location = response.headers.location;
    assert(location !== undefined);
    return location;
  });
  const grantBase = (location: string) => location.slice(0, location.lastIndexOf("/"));
  const read = (url: string, token: string | null = null) =>
    request("GET", url, token).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (text) => [response.status, text] as const),
      ),
    );
  return { client, library, reader, operator, request, direct, upload, grantFor, grantBase, read };
});

const run = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.provide(makeArtifactStackLayer()));

describe("artifact HTTP routes", () => {
  it.effect("refuses direct links and uploads without a session, and uploads without operate", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        expect((yield* h.direct("media/readme.md", "", null)).status).toBe(401);
        expect((yield* h.upload("projectId=family&path=x.png", PNG_BYTES, null)).status).toBe(401);
        expect(
          (yield* h.upload("projectId=family&path=x.png", PNG_BYTES, h.reader.token)).status,
        ).toBe(403);
      }),
    ),
  );

  it.effect("redirects HTML files and sites to a short-lived grant URL, never serving them", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const site = yield* h.direct("trips/florida/trip-companion");
        expect(site.status).toBe(302);
        expect(site.headers["cache-control"]).toBe("private, no-store");
        expect(site.headers["referrer-policy"]).toBe("no-referrer");
        expect(site.headers.location).toMatch(/^\/api\/artifacts\/serve\/[^/]+\/index\.html$/);
        expect(yield* site.text).toBe("");
        const slashed = yield* h.direct("trips/florida/trip-companion/");
        expect(slashed.status).toBe(302);
        expect(slashed.headers.location).toMatch(/^\/api\/artifacts\/serve\/[^/]+\/index\.html$/);
        expect((yield* h.direct("trips/florida/trip-companion//")).status).toBe(404);
        expect(
          (yield* h.request(
            "HEAD",
            "/api/artifacts/direct/family/trips/florida/trip-companion",
            h.reader.token,
          )).status,
        ).toBe(302);

        const page = yield* h.grantFor("notes/standalone.html");
        expect(page).toMatch(/^\/api\/artifacts\/serve\/[^/]+\/standalone\.html$/);
        expect(page).not.toContain("/direct/");
      }),
    ),
  );

  it.effect("serves other files inline with nosniff, as downloads, and sites as zips", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const png = yield* h.direct("media/chart.png");
        expect(png.status).toBe(200);
        expect(png.headers["content-type"]).toBe("image/png");
        expect(png.headers["x-content-type-options"]).toBe("nosniff");
        expect(png.headers["cache-control"]).toBe("private, no-cache");
        expect(new Uint8Array(yield* png.arrayBuffer)).toEqual(PNG_BYTES);
        const pngHead = yield* h.request(
          "HEAD",
          "/api/artifacts/direct/family/media/chart.png",
          h.reader.token,
        );
        expect({
          status: pngHead.status,
          type: pngHead.headers["content-type"],
          length: pngHead.headers["content-length"],
          body: yield* pngHead.text,
        }).toEqual({
          status: 200,
          type: "image/png",
          length: String(PNG_BYTES.byteLength),
          body: "",
        });

        const pdf = yield* h.direct("media/report.pdf");
        expect(pdf.headers["content-type"]).toBe("application/pdf");
        expect(pdf.headers["x-content-type-options"]).toBe("nosniff");

        const markdown = yield* h.direct("media/readme.md");
        expect(markdown.headers["content-type"]).toBe("text/markdown; charset=utf-8");
        expect(yield* markdown.text).toBe("# Readme\n");

        const svg = yield* h.direct("media/diagram.svg");
        expect(svg.headers["content-type"]).toBe("image/svg+xml");
        expect(svg.headers["content-security-policy"]).toBe(
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );

        const download = yield* h.direct("media/readme.md", "?download=1");
        expect(download.headers["content-disposition"]).toBe('attachment; filename="readme.md"');
        expect(download.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
        expect(download.headers["cache-control"]).toBe("private, no-store");

        const htmlDownload = yield* h.direct("notes/standalone.html", "?download=1");
        expect(htmlDownload.status).toBe(200);
        expect(htmlDownload.headers["content-type"]).toBe("application/octet-stream");
        expect(htmlDownload.headers["content-disposition"]).toBe(
          'attachment; filename="standalone.html"',
        );

        const zip = yield* h.direct("trips/florida/trip-companion", "?format=zip");
        expect(zip.status).toBe(200);
        expect(zip.headers["content-type"]).toBe("application/zip");
        expect(zip.headers["content-disposition"]).toBe(
          'attachment; filename="trip-companion.zip"',
        );
        expect(zip.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
        const entries = yield* extractZipEntries(new Uint8Array(yield* zip.arrayBuffer));
        expect(entries.map((entry) => entry.relativePath).toSorted()).toEqual(
          Object.keys(TRIP_SITE_FILES)
            .map((name) => `trip-companion/${name}`)
            .toSorted(),
        );
      }),
    ),
  );

  it.effect(
    "a site download grant answers with the site's zip without a session, now or at a revision",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const service = yield* ArtifactService;
          const delivery = yield* ArtifactDelivery;
          const site = h.library.tripSite;
          const zipNames = (response: HttpClientResponse.HttpClientResponse) =>
            Effect.flatMap(response.arrayBuffer, (bytes) =>
              Effect.map(extractZipEntries(new Uint8Array(bytes)), (entries) =>
                entries.map((entry) => entry.relativePath).toSorted(),
              ),
            );
          const allFiles = Object.keys(TRIP_SITE_FILES)
            .map((name) => `trip-companion/${name}`)
            .toSorted();

          const current = yield* delivery.issueGrant({
            projectId: FAMILY,
            key: site.key,
            download: true,
          });
          expect(current.entryFileName).toBe("trip-companion.zip");
          expect(current.relativeUrl).toMatch(/\/trip-companion\.zip$/);
          const response = yield* h.request("GET", current.relativeUrl);
          expect(response.status).toBe(200);
          expect(response.headers).toMatchObject({
            "content-type": "application/zip",
            "content-disposition": 'attachment; filename="trip-companion.zip"',
            "access-control-allow-origin": "*",
          });
          expect(yield* zipNames(response)).toEqual(allFiles);
          expect(
            (yield* h.request("GET", `${h.grantBase(current.relativeUrl)}/index.html`)).status,
          ).toBe(404);

          yield* service.update({
            projectId: FAMILY,
            key: site.key,
            siteFiles: [{ relativePath: "index.html", content: "<title>Slim</title>" }],
            actor: PATRICK,
          });
          expect(yield* zipNames(yield* h.request("GET", current.relativeUrl))).toEqual([
            "trip-companion/index.html",
          ]);
          const old = yield* delivery.issueGrant({
            projectId: FAMILY,
            key: site.key,
            revision: site.revision,
            download: true,
          });
          expect(yield* zipNames(yield* h.request("GET", old.relativeUrl))).toEqual(allFiles);

          yield* service.delete({ projectId: FAMILY, key: site.key, actor: PATRICK });
          yield* service.create({
            projectId: FAMILY,
            path: site.path,
            siteFiles: [{ relativePath: "index.html", content: "<title>Someone else</title>" }],
            actor: PATRICK,
          });
          expect((yield* h.request("GET", current.relativeUrl)).status).toBe(404);
          expect((yield* h.request("GET", old.relativeUrl)).status).toBe(404);
        }),
      ),
  );

  it.effect(
    "a site grant serves the site's files under the sandbox, with CORS for null origins",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const base = h.grantBase(yield* h.grantFor("trips/florida/trip-companion"));

          const index = yield* h.request("GET", `${base}/index.html`);
          expect(index.status).toBe(200);
          expect(index.headers["content-type"]).toBe("text/html; charset=utf-8");
          expect(index.headers["content-security-policy"]).toBe(
            "sandbox allow-scripts allow-forms allow-popups allow-downloads",
          );
          expect(index.headers["x-content-type-options"]).toBe("nosniff");
          expect(index.headers["referrer-policy"]).toBe("no-referrer");
          expect(index.headers["cache-control"]).toBe("private, no-store");
          expect(index.headers["access-control-allow-origin"]).toBe("*");
          expect(index.headers["access-control-allow-credentials"]).toBeUndefined();
          expect(yield* index.text).toBe(TRIP_SITE_FILES["index.html"]);

          const types = {
            "app.js": "text/javascript; charset=utf-8",
            "lib/format.js": "text/javascript; charset=utf-8",
            "lib/extra.mjs": "text/javascript; charset=utf-8",
            "data/stops.json": "application/json; charset=utf-8",
            "styles.css": "text/css; charset=utf-8",
          };
          for (const [name, type] of Object.entries(types)) {
            const response = yield* h.request("GET", `${base}/${name}`);
            expect({
              name,
              status: response.status,
              type: response.headers["content-type"],
            }).toEqual({
              name,
              status: 200,
              type,
            });
            expect(response.headers["access-control-allow-origin"]).toBe("*");
            expect(yield* response.text).toBe(TRIP_SITE_FILES[name]);
          }

          const head = yield* h.request("HEAD", `${base}/app.js`);
          expect(head.status).toBe(200);
          expect(head.headers["content-length"]).toBe(
            String(new TextEncoder().encode(TRIP_SITE_FILES["app.js"]).byteLength),
          );

          const preflight = yield* h.request("OPTIONS", `${base}/data/stops.json`);
          expect(preflight.status).toBe(204);
          expect(preflight.headers["access-control-allow-origin"]).toBe("*");
          expect(preflight.headers["access-control-allow-methods"]).toBe("GET, HEAD, OPTIONS");
          expect(preflight.headers["access-control-allow-headers"]).toBe("Range, If-None-Match");
          expect(preflight.headers["access-control-max-age"]).toBe("600");
          expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
        }),
      ),
  );

  it.effect(
    "a site grant refuses every path out of the site, including links and reserved folders",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const delivery = yield* ArtifactDelivery;
          const location = yield* h.grantFor("trips/florida/trip-companion");
          const base = h.grantBase(location);
          const token = base.slice("/api/artifacts/serve/".length);

          for (const subpath of [
            "../sibling-secret.md",
            "%2e%2e/sibling-secret.md",
            "..%2Fsibling-secret.md",
            "./..%2Fsibling-secret.md",
            "../other-site/secret.json",
            "lib/../../sibling-secret.md",
            ".git/HEAD",
            ".GIT/config",
            ".t3-artifacts/meta.json",
            "%00index.html",
            "lib\\format.js",
            "/etc/passwd",
            "/",
            "lib//",
            "../",
            "leak.md",
            "missing.js",
          ]) {
            expect({ subpath, file: yield* delivery.resolveGrantRequest(token, subpath) }).toEqual({
              subpath,
              file: null,
            });
          }

          for (const subpath of [
            "..%2Fsibling-secret.md",
            "%2e%2e%2Fsibling-secret.md",
            "leak.md",
            ".git/HEAD",
            ".t3-artifacts/meta.json",
          ]) {
            const response = yield* h.request("GET", `${base}/${subpath}`);
            const text = yield* response.text;
            expect({
              subpath,
              status: response.status,
              leaked: text.includes(SECRET_MARKER),
            }).toEqual({
              subpath,
              status: 404,
              leaked: false,
            });
          }
          expect((yield* h.request("GET", `${base}/../other-site/secret.json`)).status).toBe(404);
        }),
      ),
  );

  it.effect("a single-file grant serves only its own file, not a sibling in the same folder", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const location = yield* h.grantFor("notes/standalone.html");
        const page = yield* h.request("GET", location);
        expect(page.status).toBe(200);
        expect(page.headers["content-security-policy"]).toBe(
          "sandbox allow-scripts allow-forms allow-popups allow-downloads",
        );
        const sibling = yield* h.request("GET", `${h.grantBase(location)}/sibling-secret.md`);
        expect(sibling.status).toBe(404);
        expect(yield* sibling.text).not.toContain(SECRET_MARKER);
      }),
    ),
  );

  it.effect("expired and tampered grants answer 404", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const site = yield* h.grantFor("trips/florida/trip-companion");
        const page = yield* h.grantFor("notes/standalone.html");
        const [sitePayload, siteSignature] = h.grantBase(site).split("/").at(-1)!.split(".");
        const [pagePayload] = h.grantBase(page).split("/").at(-1)!.split(".");
        const flipped = `${siteSignature!.slice(0, -1)}${siteSignature!.endsWith("A") ? "B" : "A"}`;

        expect((yield* h.request("GET", site)).status).toBe(200);
        for (const forged of [
          `${sitePayload}.${flipped}`,
          `${pagePayload}.${siteSignature}`,
          `${sitePayload}`,
          `${sitePayload}.`,
        ]) {
          const response = yield* h.request("GET", `/api/artifacts/serve/${forged}/index.html`);
          expect({ forged, status: response.status }).toEqual({ forged, status: 404 });
        }

        yield* TestClock.adjust("16 minutes");
        expect((yield* h.request("GET", site)).status).toBe(404);
        expect((yield* h.request("GET", page)).status).toBe(404);
      }),
    ),
  );

  it.effect("rev serves the version from Git after the file and the site change", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const plan = yield* service.create({
          projectId: FAMILY,
          path: "notes/plan.md",
          content: "first plan\n",
          actor: PATRICK,
        });
        assert(plan.revision !== null);
        yield* service.update({
          projectId: FAMILY,
          key: plan.key,
          content: "second plan\n",
          actor: PATRICK,
        });
        expect(yield* (yield* h.direct("notes/plan.md")).text).toBe("second plan\n");
        expect(yield* (yield* h.direct("notes/plan.md", `?rev=${plan.revision}`)).text).toBe(
          "first plan\n",
        );
        expect(
          yield* (yield* h.direct("notes/plan.md", `?rev=${plan.revision.slice(0, 7)}`)).text,
        ).toBe("first plan\n");
        expect((yield* h.direct("notes/plan.md", "?rev=not-a-sha")).status).toBe(400);

        const before = h.library.tripSite.revision;
        assert(before !== null);
        yield* service.update({
          projectId: FAMILY,
          key: h.library.tripSite.key,
          siteFiles: Object.entries({
            ...TRIP_SITE_FILES,
            "index.html": "<!doctype html><title>Rewritten</title>",
          }).map(([relativePath, content]) => ({ relativePath, content })),
          actor: PATRICK,
        });
        const current = yield* h.request("GET", yield* h.grantFor("trips/florida/trip-companion"));
        expect(yield* current.text).toContain("Rewritten");
        const old = yield* h.grantFor("trips/florida/trip-companion", `?rev=${before}`);
        expect(yield* (yield* h.request("GET", old)).text).toBe(TRIP_SITE_FILES["index.html"]);
        const oldApp = yield* h.request("GET", `${h.grantBase(old)}/app.js`);
        expect(yield* oldApp.text).toBe(TRIP_SITE_FILES["app.js"]);
      }),
    ),
  );

  it.effect("uploads files and zipped sites, overwrites on request, and refuses zip slips", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const json = (response: HttpClientResponse.HttpClientResponse) =>
          response.json.pipe(Effect.flatMap(decodeSummary));

        const created = yield* h.upload(
          `projectId=family&path=uploads/photo.png&title=Photo&threadId=${THREAD}`,
          PNG_BYTES,
        );
        expect(created.status).toBe(201);
        expect(created.headers["cache-control"]).toBe("no-store");
        const photo = yield* json(created);
        expect(photo).toMatchObject({
          path: "uploads/photo.png",
          kind: "image",
          title: "Photo",
          createdByThreadId: THREAD,
        });
        expect(new Uint8Array(yield* (yield* h.direct("uploads/photo.png")).arrayBuffer)).toEqual(
          PNG_BYTES,
        );

        expect((yield* h.upload("projectId=family&path=uploads/photo.png", PNG_BYTES)).status).toBe(
          409,
        );
        const replacement = new Uint8Array([...PNG_BYTES, 7, 7]);
        const overwritten = yield* h.upload(
          "projectId=family&path=uploads/photo.png&overwrite=1",
          replacement,
        );
        expect(overwritten.status).toBe(200);
        expect((yield* json(overwritten)).artifactId).toBe(photo.artifactId);
        const plain = yield* h.upload("projectId=family&path=uploads/plain.png", PNG_BYTES);
        expect((yield* json(plain)).createdByThreadId).toBeUndefined();
        const oversized = yield* h.upload(
          "projectId=family&path=uploads/huge.bin",
          new Uint8Array(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1),
        );
        expect(oversized.status).toBe(413);
        expect(new Uint8Array(yield* (yield* h.direct("uploads/photo.png")).arrayBuffer)).toEqual(
          replacement,
        );

        const encoder = new TextEncoder();
        const siteZip = createZipBuffer([
          { relativePath: "mini/index.html", bytes: encoder.encode("<!doctype html><p>mini</p>") },
          { relativePath: "mini/app.js", bytes: encoder.encode("export {};\n") },
        ]);
        const site = yield* h.upload("projectId=family&path=uploads/mini&extractZip=true", siteZip);
        expect(site.status).toBe(201);
        expect(yield* json(site)).toMatchObject({
          path: "uploads/mini",
          kind: "site",
          fileCount: 2,
        });
        expect((yield* h.direct("uploads/mini")).status).toBe(302);

        const slip = createZipBuffer([
          { relativePath: "index.html", bytes: encoder.encode("<p>ok</p>") },
          { relativePath: "../../escaped.txt", bytes: encoder.encode("escaped") },
        ]);
        expect(
          (yield* h.upload("projectId=family&path=uploads/slip&extractZip=1", slip)).status,
        ).toBe(400);
        expect(yield* fs.exists(path.join(h.library.projectDir, "..", "escaped.txt"))).toBe(false);
        expect(yield* fs.exists(path.join(h.library.projectDir, "uploads", "slip"))).toBe(false);

        expect((yield* h.upload("path=uploads/none.png", PNG_BYTES)).status).toBe(400);
        expect(
          (yield* h.upload("projectId=family&path=uploads/a.png&threadId=", PNG_BYTES)).status,
        ).toBe(400);
      }),
    ),
  );

  it.effect("refuses an upload credited to a thread from another project", () => {
    const shells: Record<string, Pick<OrchestrationV2ThreadShell, "projectId" | "deletedAt">> = {
      [THREAD]: { projectId: FAMILY, deletedAt: null },
      [OTHER_THREAD]: { projectId: WORKSHOP, deletedAt: null },
    };
    // The route reads only getThreadShell.
    const threads = {
      getThreadShell: (threadId: ThreadId) => Effect.succeed(shells[threadId] ?? null),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"];
    return run(
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const refused = yield* h.upload(
          `projectId=family&path=uploads/cross.png&threadId=${OTHER_THREAD}`,
          PNG_BYTES,
        );
        expect(refused.status).toBe(400);
        expect(yield* refused.json).toEqual({ error: "threadId does not belong to that project." });
        expect(
          (yield* h.upload(
            "projectId=family&path=uploads/ghost.png&threadId=thread-ghost",
            PNG_BYTES,
          )).status,
        ).toBe(400);
        expect(yield* fs.exists(path.join(h.library.projectDir, "uploads"))).toBe(false);

        const own = yield* h.upload(
          `projectId=family&path=uploads/own.png&threadId=${THREAD}`,
          PNG_BYTES,
        );
        expect(own.status).toBe(201);
      }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, threads)),
    );
  });

  it.effect("a direct link never follows a symlink into .git or .t3-artifacts", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.symlink("../.git", path.join(h.library.projectDir, "notes", "g"));
        yield* fs.symlink("../.t3-artifacts", path.join(h.library.projectDir, "notes", "m"));
        for (const artifactPath of ["notes/g/config", "notes/g/HEAD", "notes/m/meta.json"]) {
          for (const query of ["", "?download=1"]) {
            const response = yield* h.direct(artifactPath, query);
            const text = yield* response.text;
            expect({
              artifactPath,
              query,
              status: response.status,
              leaked:
                text.includes("[core]") ||
                text.includes("refs/heads") ||
                text.includes('"artifacts"'),
            }).toEqual({ artifactPath, query, status: 400, leaked: false });
          }
        }
      }),
    ),
  );

  it.effect("rev never serves a symlink committed to history", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* ArtifactGit;
        const service = yield* ArtifactService;
        const dir = h.library.projectDir;
        yield* fs.symlink("sibling-secret.md", path.join(dir, "notes", "link.md"));
        yield* fs.symlink("standalone.html", path.join(dir, "notes", "link.html"));
        const rev = yield* git.commit({
          projectDir: dir,
          paths: ["trips/florida/trip-companion/leak.md", "notes/link.md", "notes/link.html"],
          message: "Commit links",
          actor: PATRICK,
        });
        assert(rev !== null);

        const old = yield* h.grantFor("trips/florida/trip-companion", `?rev=${rev}`);
        expect((yield* h.request("GET", old)).status).toBe(200);
        const leak = yield* h.request("GET", `${h.grantBase(old)}/leak.md`);
        expect(leak.status).toBe(404);
        expect(yield* leak.text).not.toContain("sibling-secret");

        for (const name of ["link.md", "link.html"]) {
          yield* fs.remove(path.join(dir, "notes", name));
          yield* fs.writeFileString(path.join(dir, "notes", name), "regular now");
          const response = yield* h.direct(`notes/${name}`, `?rev=${rev}`);
          expect({ name, status: response.status }).toEqual({ name, status: 400 });
          expect(yield* response.text).not.toContain("sibling-secret");
          expect(
            yield* service
              .get({ projectId: FAMILY, key: `path:notes/${name}`, revision: rev })
              .pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "ok" })),
          ).toBe("invalid_path");
        }
      }),
    ),
  );

  it.effect("rev answers 404 before minting a grant for a file the revision did not have", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const before = h.library.tripSite.revision;
        assert(before !== null);
        for (const artifactPath of ["notes/standalone.html", "trips/florida/other-site"]) {
          const response = yield* h.direct(artifactPath, `?rev=${before}`);
          expect({
            artifactPath,
            status: response.status,
            location: response.headers.location,
          }).toEqual({ artifactPath, status: 404, location: undefined });
        }
        expect((yield* h.direct("notes/standalone.html", "?rev=0000000")).status).toBe(404);
      }),
    ),
  );

  it.effect("a site grant serves index.html for the site and its folders", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        yield* service.create({
          projectId: FAMILY,
          path: "sites/docs",
          siteFiles: [
            { relativePath: "index.html", content: "<p>home</p>" },
            { relativePath: "about/index.html", content: "<p>about</p>" },
          ],
          actor: PATRICK,
        });
        const base = h.grantBase(yield* h.grantFor("sites/docs"));
        for (const [subpath, body] of [
          ["", "<p>home</p>"],
          ["about/", "<p>about</p>"],
        ] as const) {
          const response = yield* h.request("GET", `${base}/${subpath}`);
          expect({
            subpath,
            status: response.status,
            csp: response.headers["content-security-policy"],
            body: yield* response.text,
          }).toEqual({ subpath, status: 200, csp: DOCUMENT_CSP, body });
        }
        expect((yield* h.request("GET", `${base}/about//`)).status).toBe(404);
        expect((yield* h.request("GET", `${base}/missing/`)).status).toBe(404);
        const token = base.slice("/api/artifacts/serve/".length);
        for (const subpath of ["about//", "../", "%2e%2e/", "/", ".git/", "about%2F"]) {
          expect({ subpath, file: yield* delivery.resolveGrantRequest(token, subpath) }).toEqual({
            subpath,
            file: null,
          });
        }

        const page = yield* h.grantFor("notes/standalone.html");
        const pageToken = h.grantBase(page).slice("/api/artifacts/serve/".length);
        for (const subpath of ["", "standalone.html/"]) {
          expect(yield* delivery.resolveGrantRequest(pageToken, subpath)).toBeNull();
        }
      }),
    ),
  );

  it.effect("direct links serve scripts and styles only under a sandbox policy", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        for (const [name, type] of [
          ["app.js", "text/javascript; charset=utf-8"],
          ["lib/extra.mjs", "text/javascript; charset=utf-8"],
          ["styles.css", "text/css; charset=utf-8"],
        ] as const) {
          const response = yield* h.direct(`trips/florida/trip-companion/${name}`);
          expect({
            name,
            status: response.status,
            type: response.headers["content-type"],
            csp: response.headers["content-security-policy"],
          }).toEqual({ name, status: 200, type, csp: "default-src 'none'; sandbox" });
        }
        const markdown = yield* h.direct("media/readme.md");
        expect(markdown.headers["content-security-policy"]).toBeUndefined();

        const base = h.grantBase(yield* h.grantFor("trips/florida/trip-companion"));
        const granted = yield* h.request("GET", `${base}/app.js`);
        expect(granted.headers["content-security-policy"]).toBeUndefined();
      }),
    ),
  );

  it.effect("an old file grant and id link never serve whatever later takes the old path", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const create = (path: string, content: string) =>
          service.create({ projectId: FAMILY, path, content, actor: PATRICK });
        const original = yield* create("notes/source.md", "# Original\n");
        assert(original.artifactId !== null);
        expect(original.directPath).toBe(
          `/api/artifacts/direct/family/notes/source.md?id=${original.artifactId}`,
        );
        const grant = (yield* delivery.issueGrant({ projectId: FAMILY, key: original.key }))
          .relativeUrl;
        expect(yield* h.read(grant)).toEqual([200, "# Original\n"]);

        yield* service.update({
          projectId: FAMILY,
          key: original.key,
          content: "# Edited\n",
          actor: PATRICK,
        });
        expect(yield* h.read(grant)).toEqual([200, "# Edited\n"]);
        yield* service.move({
          projectId: FAMILY,
          key: original.key,
          toPath: "archive/renamed.md",
          actor: PATRICK,
        });
        yield* create("notes/source.md", "# Replacement\n");
        expect(yield* h.read(grant)).toEqual([404, "Not Found"]);
        expect(yield* h.read(original.directPath, h.reader.token)).toEqual([200, "# Edited\n"]);
        expect(
          yield* h.read("/api/artifacts/direct/family/notes/source.md", h.reader.token),
        ).toEqual([200, "# Replacement\n"]);

        yield* service.delete({ projectId: FAMILY, key: "path:notes/source.md", actor: PATRICK });
        yield* create("notes/source.md", "# Third occupant\n");
        expect(yield* h.read(grant)).toEqual([404, "Not Found"]);

        yield* service.delete({ projectId: FAMILY, key: original.key, actor: PATRICK });
        yield* create("archive/renamed.md", "# Fourth occupant\n");
        for (const link of [
          original.directPath,
          `/api/artifacts/direct/family/archive/renamed.md?id=${original.artifactId}`,
        ]) {
          expect({ link, status: (yield* h.read(link, h.reader.token))[0] }).toEqual({
            link,
            status: 404,
          });
        }
        expect(yield* h.read(grant)).toEqual([404, "Not Found"]);
      }),
    ),
  );

  it.effect(
    "an old site grant never serves a replacement site, and an id link follows the move",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const service = yield* ArtifactService;
          const site = (path: string, files: Readonly<Record<string, string>>) =>
            service.create({
              projectId: FAMILY,
              path,
              siteFiles: Object.entries(files).map(([relativePath, content]) => ({
                relativePath,
                content,
              })),
              actor: PATRICK,
            });
          const original = yield* site("sites/original", {
            "index.html": "<title>Original Site</title>",
            "app.js": "original()",
          });
          assert(original.artifactId !== null);
          const base = h.grantBase(yield* h.grantFor("sites/original"));
          expect(yield* h.read(`${base}/index.html`)).toEqual([
            200,
            "<title>Original Site</title>",
          ]);
          yield* service.update({
            projectId: FAMILY,
            key: original.key,
            siteFiles: [
              { relativePath: "index.html", content: "<title>Original Site v2</title>" },
              { relativePath: "app.js", content: "original()" },
            ],
            actor: PATRICK,
          });
          expect(yield* h.read(`${base}/index.html`)).toEqual([
            200,
            "<title>Original Site v2</title>",
          ]);

          yield* service.move({
            projectId: FAMILY,
            key: original.key,
            toPath: "sites/archive",
            actor: PATRICK,
          });
          yield* site("sites/original", {
            "index.html": "<title>Replacement Site</title>",
            "private.json": '{"secret":"NEW-PRIVATE-CONTENT"}',
          });
          for (const name of ["index.html", "private.json", "app.js", ""]) {
            const [status, text] = yield* h.read(`${base}/${name}`);
            expect({ name, status, leaked: text.includes("NEW-PRIVATE") }).toEqual({
              name,
              status: 404,
              leaked: false,
            });
          }

          const followed = yield* h.direct("sites/original", `?id=${original.artifactId}`);
          expect(followed.status).toBe(302);
          const movedBase = h.grantBase(followed.headers.location!);
          expect(yield* h.read(`${movedBase}/index.html`)).toEqual([
            200,
            "<title>Original Site v2</title>",
          ]);
          expect(yield* h.read(`${movedBase}/private.json`)).toEqual([404, "Not Found"]);
          expect(
            yield* h.read(
              `/api/artifacts/direct/family/sites/original/app.js?id=${original.artifactId}`,
              h.reader.token,
            ),
          ).toEqual([200, "original()"]);
          expect(
            (yield* h.direct("sites/original/private.json", `?id=${original.artifactId}`)).status,
          ).toBe(404);
          expect((yield* h.direct("sites/original/private.json")).status).toBe(200);
        }),
      ),
  );

  it.effect("an old grant to an untracked file or site never serves a replacement", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const onDisk = (relativePath: string) =>
          path.join(h.library.projectDir, ...relativePath.split("/"));
        const write = (relativePath: string, text: string) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(path.dirname(onDisk(relativePath)), { recursive: true });
            yield* fs.writeFileString(onDisk(relativePath), text);
          });

        yield* write("inbox/drop.html", "<p>first</p>");
        const page = yield* h.grantFor("inbox/drop.html");
        expect(yield* h.read(page)).toEqual([200, "<p>first</p>"]);
        yield* write("inbox/drop.html", "<p>edited in place</p>");
        expect(yield* h.read(page)).toEqual([200, "<p>edited in place</p>"]);
        yield* fs.remove(onDisk("inbox/drop.html"));
        yield* write("inbox/drop.html", "<p>replacement</p>");
        expect(yield* h.read(page)).toEqual([404, "Not Found"]);

        const second = yield* h.grantFor("inbox/drop.html");
        expect(yield* h.read(second)).toEqual([200, "<p>replacement</p>"]);
        yield* fs.rename(onDisk("inbox/drop.html"), onDisk("inbox/kept.html"));
        yield* write("inbox/drop.html", "<p>another</p>");
        expect(yield* h.read(second)).toEqual([404, "Not Found"]);

        const third = yield* h.grantFor("inbox/drop.html");
        yield* service.update({
          projectId: FAMILY,
          key: "path:inbox/drop.html",
          title: "Now tracked",
          actor: PATRICK,
        });
        expect(yield* h.read(third)).toEqual([404, "Not Found"]);

        yield* write("inbox/note.md", "# Note\n");
        const note = (yield* delivery.issueGrant({ projectId: FAMILY, key: "path:inbox/note.md" }))
          .relativeUrl;
        expect(yield* h.read(note)).toEqual([200, "# Note\n"]);
        yield* fs.remove(onDisk("inbox/note.md"));
        yield* write("inbox/note.md", "# Different note\n");
        expect(yield* h.read(note)).toEqual([404, "Not Found"]);

        yield* write("inbox/site/index.html", "<p>site one</p>");
        const siteBase = h.grantBase(yield* h.grantFor("inbox/site"));
        yield* write("inbox/site/extra.js", "added()");
        expect(yield* h.read(`${siteBase}/extra.js`)).toEqual([200, "added()"]);
        yield* fs.remove(onDisk("inbox/site"), { recursive: true });
        yield* write("inbox/site/index.html", "<p>site two</p>");
        yield* write("inbox/site/secret.json", "{}");
        expect(yield* h.read(`${siteBase}/index.html`)).toEqual([404, "Not Found"]);
        expect(yield* h.read(`${siteBase}/secret.json`)).toEqual([404, "Not Found"]);
      }),
    ),
  );

  it.effect(
    "a grant to an untracked file or site ends with it when birth times do not differ",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        const fs = yield* FileSystem.FileSystem;
        const page = `${h.library.projectDir}/inbox/drop.html`;
        const site = `${h.library.projectDir}/inbox/site`;
        const write = Effect.fn("write")(function* (text: string) {
          yield* fs.makeDirectory(site, { recursive: true });
          yield* fs.writeFileString(`${site}/index.html`, text);
          yield* fs.writeFileString(page, text);
        });
        for (let round = 0; round < 5; round++) {
          yield* write("first");
          const grants = [yield* h.grantFor("inbox/drop.html"), yield* h.grantFor("inbox/site")];
          yield* write("edited");
          for (const grant of grants) expect(yield* h.read(grant)).toEqual([200, "edited"]);

          yield* fs.remove(page);
          yield* fs.remove(site, { recursive: true });
          yield* write("replacement");
          for (const grant of grants) expect(yield* h.read(grant)).toEqual([404, "Not Found"]);
        }
      }).pipe(Effect.provide(makeArtifactStackLayer({ platform: layerWithoutBirthtimes }))),
  );

  it.effect(
    "a zip grant to an untracked site never serves the artifact archived from its path",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const fs = yield* FileSystem.FileSystem;
          const service = yield* ArtifactService;
          const delivery = yield* ArtifactDelivery;
          const siteFiles = [{ relativePath: "index.html", content: "archived" }];
          const { key } = yield* service.create({
            projectId: FAMILY,
            path: "inbox/site",
            siteFiles,
            actor: PATRICK,
          });
          yield* service.archive({ projectId: FAMILY, key, actor: PATRICK });

          const site = `${h.library.projectDir}/inbox/site`;
          yield* fs.makeDirectory(site, { recursive: true });
          yield* fs.writeFileString(`${site}/index.html`, "untracked");
          const target = yield* service.resolveArtifactTarget({
            projectId: FAMILY,
            path: "inbox/site",
          });
          const grant = yield* delivery.issueTargetGrant(target, { download: true });
          expect((yield* h.request("GET", grant.relativeUrl)).status).toBe(200);
          yield* fs.remove(`${site}/index.html`);
          expect(yield* h.read(grant.relativeUrl)).toEqual([404, "Not Found"]);
        }),
      ),
  );

  it.effect(
    "an id link with rev, and a grant at a revision, read the artifact before its move",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const service = yield* ArtifactService;
          const delivery = yield* ArtifactDelivery;
          const plan = yield* service.create({
            projectId: FAMILY,
            path: "notes/source.md",
            content: "# Original\n",
            actor: PATRICK,
          });
          yield* service.update({
            projectId: FAMILY,
            key: plan.key,
            content: "# Edited\n",
            actor: PATRICK,
          });
          yield* service.move({
            projectId: FAMILY,
            key: plan.key,
            toPath: "archive/renamed.md",
            actor: PATRICK,
          });
          expect(yield* h.read(`${plan.directPath}&rev=${plan.revision}`, h.reader.token)).toEqual([
            200,
            "# Original\n",
          ]);
          expect(
            yield* h.read(
              `/api/artifacts/direct/family/archive/renamed.md?rev=${plan.revision}`,
              h.reader.token,
            ),
          ).toEqual([200, "# Original\n"]);
          expect((yield* h.direct("notes/source.md", `?rev=${plan.revision}`)).status).toBe(404);
          const before = h.library.tripSite.revision;
          expect(
            (yield* h.direct("archive/renamed.md", `?id=${plan.artifactId}&rev=${before}`)).status,
          ).toBe(404);
          for (const bad of ["dirty:0123456789abcdef", "HEAD"]) {
            expect((yield* h.direct("archive/renamed.md", `?rev=${bad}`)).status).toBe(400);
          }

          const site = yield* service.create({
            projectId: FAMILY,
            path: "sites/original",
            siteFiles: [
              { relativePath: "index.html", content: "<title>One</title>" },
              { relativePath: "app.js", content: "one()" },
            ],
            actor: PATRICK,
          });
          yield* service.update({
            projectId: FAMILY,
            key: site.key,
            siteFiles: [{ relativePath: "index.html", content: "<title>Two</title>" }],
            actor: PATRICK,
          });
          yield* service.move({
            projectId: FAMILY,
            key: site.key,
            toPath: "sites/archive",
            actor: PATRICK,
          });
          const old = yield* h.request(
            "GET",
            `${site.directPath}&rev=${site.revision}`,
            h.reader.token,
          );
          expect(old.status).toBe(302);
          const oldBase = h.grantBase(old.headers.location!);
          expect(yield* h.read(`${oldBase}/index.html`)).toEqual([200, "<title>One</title>"]);
          expect(yield* h.read(`${oldBase}/app.js`)).toEqual([200, "one()"]);

          const granted = yield* delivery.issueGrant({
            projectId: FAMILY,
            key: site.key,
            revision: site.revision,
          });
          expect(yield* h.read(granted.relativeUrl)).toEqual([200, "<title>One</title>"]);
          expect(yield* h.read(`${h.grantBase(granted.relativeUrl)}/app.js`)).toEqual([
            200,
            "one()",
          ]);
          const zip = yield* h.request(
            "GET",
            `${site.directPath}&rev=${site.revision}&format=zip`,
            h.reader.token,
          );
          expect(zip.headers["content-disposition"]).toBe('attachment; filename="original.zip"');
          expect(
            (yield* extractZipEntries(new Uint8Array(yield* zip.arrayBuffer))).map(
              (entry) => entry.relativePath,
            ),
          ).toEqual(["original/app.js", "original/index.html"]);
        }),
      ),
  );

  it.effect("threads share a project's links, and another project's links reach none of them", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const family = yield* service.create({
          projectId: FAMILY,
          path: "plans/shared.html",
          content: "<p>family plan</p>",
          actor: { ...PATRICK, threadId: THREAD },
        });
        assert(family.artifactId !== null);
        const workshop = yield* service.create({
          projectId: WORKSHOP,
          path: "plans/shared.html",
          content: "<p>workshop plan</p>",
          actor: PATRICK,
        });

        const overwritten = yield* h.upload(
          `projectId=family&path=plans/shared.html&overwrite=1&threadId=${OTHER_THREAD}`,
          new TextEncoder().encode("<p>family plan, by another thread</p>"),
        );
        expect(overwritten.status).toBe(200);
        expect(yield* overwritten.json).toMatchObject({
          artifactId: family.artifactId,
          createdByThreadId: THREAD,
        });
        expect(yield* h.read(yield* h.grantFor("plans/shared.html"))).toEqual([
          200,
          "<p>family plan, by another thread</p>",
        ]);

        const workshopDirect = (rest: string) =>
          h.request("GET", `/api/artifacts/direct/workshop/${rest}`, h.reader.token);
        for (const rest of [
          `plans/shared.html?id=${family.artifactId}`,
          `trips/florida/trip-companion?id=${h.library.tripSite.artifactId}`,
          "trips/florida/trip-companion",
          "media/readme.md",
          `plans/shared.html?id=${family.artifactId}&rev=${family.revision}`,
        ]) {
          expect({ rest, status: (yield* workshopDirect(rest)).status }).toEqual({
            rest,
            status: 404,
          });
        }
        const workshopPage = yield* workshopDirect("plans/shared.html");
        expect(workshopPage.status).toBe(302);
        expect(yield* h.read(workshopPage.headers.location!)).toEqual([
          200,
          "<p>workshop plan</p>",
        ]);
        expect(
          (yield* delivery.issueGrant({ projectId: WORKSHOP, key: family.key }).pipe(Effect.flip))
            .code,
        ).toBe("not_found");
        const workshopGrant = yield* delivery.issueGrant({
          projectId: WORKSHOP,
          key: workshop.key,
        });
        const workshopToken = h.grantBase(workshopGrant.relativeUrl);
        for (const [subpath, status] of [
          ["shared.html", 200],
          ["../../family/plans/shared.html", 404],
          ["..%2F..%2Ffamily%2Fplans%2Fshared.html", 404],
          ["media/readme.md", 404],
        ] as const) {
          const [answered, text] = yield* h.read(`${workshopToken}/${subpath}`);
          expect({ subpath, answered, leaked: text.includes("family plan") }).toEqual({
            subpath,
            answered: status,
            leaked: false,
          });
        }
      }),
    ),
  );

  it.effect("serves, redirects, zips, and uploads for a project whose id is mcp:<uuid>", () => {
    const uuid = "6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b";
    const mcpProject = ProjectId.make(`mcp:${uuid}`);
    const mcpThread = ThreadId.make("thread-mcp");
    const shells: Record<string, Pick<OrchestrationV2ThreadShell, "projectId" | "deletedAt">> = {
      [mcpThread]: { projectId: mcpProject, deletedAt: null },
      [OTHER_THREAD]: { projectId: WORKSHOP, deletedAt: null },
    };
    // The route reads only getThreadShell.
    const threads = {
      getThreadShell: (threadId: ThreadId) => Effect.succeed(shells[threadId] ?? null),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"];
    return run(
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const fs = yield* FileSystem.FileSystem;
        const { client } = yield* serveForTest(ArtifactRoutes.layer);
        const library = yield* seedTripLibrary(mcpProject);
        expect(library.projectDir.endsWith(`/projects/mcp%3A${uuid}`)).toBe(true);
        const session = yield* auth.issueSession({
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });
        const headers = { authorization: `Bearer ${session.token}` };
        const get = (url: string, token: boolean = true) =>
          client.execute(HttpClientRequest.get(url, token ? { headers } : {}));

        const site = library.tripSite;
        expect(site.directPath).toBe(
          `/api/artifacts/direct/mcp%3A${uuid}/trips/florida/trip-companion?id=${site.artifactId}`,
        );
        for (const prefix of [
          `/api/artifacts/direct/mcp%3A${uuid}`,
          `/api/artifacts/direct/mcp:${uuid}`,
        ]) {
          const readme = yield* get(`${prefix}/media/readme.md`);
          expect([readme.status, yield* readme.text], prefix).toEqual([200, "# Readme\n"]);
          const zip = yield* get(`${prefix}/trips/florida/trip-companion?format=zip`);
          expect(zip.headers["content-type"], prefix).toBe("application/zip");
          const zipped = yield* extractZipEntries(new Uint8Array(yield* zip.arrayBuffer));
          expect(zipped.map((entry) => entry.relativePath).toSorted(), prefix).toEqual(
            Object.keys(TRIP_SITE_FILES)
              .map((name) => `trip-companion/${name}`)
              .toSorted(),
          );
        }

        const redirect = yield* get(site.directPath);
        expect(redirect.status).toBe(302);
        const location = redirect.headers.location;
        assert(location !== undefined);
        expect(location).toMatch(/^\/api\/artifacts\/serve\/[^/]+\/index\.html$/);
        const base = location.slice(0, location.lastIndexOf("/"));
        const page = yield* get(location, false);
        expect(page.status).toBe(200);
        expect(page.headers["content-security-policy"]).toBe(DOCUMENT_CSP);
        expect(yield* page.text).toContain("<title>Trip Companion</title>");
        for (const asset of ["app.js", "lib/format.js", "data/stops.json", "styles.css"]) {
          const served = yield* get(`${base}/${asset}`, false);
          expect([served.status, yield* served.text], asset).toEqual([200, TRIP_SITE_FILES[asset]]);
        }
        expect((yield* get(`${base}/../sibling-secret.md`, false)).status).not.toBe(200);
        expect((yield* get(`${base}/leak.md`, false)).status).toBe(404);

        const delivery = yield* ArtifactDelivery;
        const zipGrant = yield* delivery.issueGrant({
          projectId: mcpProject,
          key: site.key,
          download: true,
        });
        const zipResponse = yield* get(zipGrant.relativeUrl, false);
        expect([zipResponse.status, zipResponse.headers["content-type"]]).toEqual([
          200,
          "application/zip",
        ]);

        const upload = (query: string) =>
          client.execute(
            HttpClientRequest.post(`/api/artifacts/upload?${query}`, {
              headers,
              body: HttpBody.uint8Array(PNG_BYTES, "application/octet-stream"),
            }),
          );
        const encodedId = encodeURIComponent(mcpProject);
        const created = yield* upload(
          `projectId=${encodedId}&path=uploads/photo.png&threadId=${mcpThread}`,
        );
        expect(created.status).toBe(201);
        expect(yield* created.json.pipe(Effect.flatMap(decodeSummary))).toMatchObject({
          projectId: mcpProject,
          path: "uploads/photo.png",
          createdByThreadId: mcpThread,
        });
        const photo = yield* get(`/api/artifacts/direct/${encodedId}/uploads/photo.png`);
        expect(new Uint8Array(yield* photo.arrayBuffer)).toEqual(PNG_BYTES);
        const cross = yield* upload(
          `projectId=${encodedId}&path=uploads/cross.png&threadId=${OTHER_THREAD}`,
        );
        expect(cross.status).toBe(400);
        expect(yield* fs.exists(`${library.projectDir}/uploads/cross.png`)).toBe(false);
      }).pipe(Effect.provideService(ThreadManagementService.ThreadManagementService, threads)),
    );
  });
});

describe("archived artifact links", () => {
  it.effect("an archived artifact answers id links and grants, never a bare path", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const note = yield* service.create({
          projectId: FAMILY,
          path: "notes/archived.md",
          content: "# Archived\n",
          actor: PATRICK,
        });
        assert(note.artifactId !== null);
        const activeGrant = (yield* delivery.issueGrant({ projectId: FAMILY, key: note.key }))
          .relativeUrl;
        expect(yield* h.read(activeGrant)).toEqual([200, "# Archived\n"]);

        yield* service.archive({ projectId: FAMILY, key: note.key, actor: PATRICK });
        expect(yield* h.read(activeGrant)).toEqual([404, "Not Found"]);
        expect(yield* h.read(note.directPath, h.reader.token)).toEqual([200, "# Archived\n"]);
        expect((yield* h.direct("notes/archived.md")).status).toBe(404);
        const archivedGrant = (yield* delivery.issueGrant({ projectId: FAMILY, key: note.key }))
          .relativeUrl;
        expect(yield* h.read(archivedGrant)).toEqual([200, "# Archived\n"]);

        const trip = h.library.tripSite;
        assert(trip.artifactId !== null);
        yield* service.archive({ projectId: FAMILY, key: trip.key, actor: PATRICK });
        expect((yield* h.direct("trips/florida/trip-companion")).status).toBe(404);
        const base = h.grantBase(
          yield* h.grantFor("trips/florida/trip-companion", `?id=${trip.artifactId}`),
        );
        for (const name of Object.keys(TRIP_SITE_FILES)) {
          expect({ name, read: yield* h.read(`${base}/${name}`) }).toEqual({
            name,
            read: [200, TRIP_SITE_FILES[name]],
          });
        }
        expect((yield* h.read(`${base}/leak.md`))[0]).toBe(404);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.symlink(
          path.join(h.library.projectDir, "trips", "florida", "sibling-secret.md"),
          path.join(
            h.library.projectDir,
            ".t3-artifacts",
            "archive",
            trip.artifactId,
            "trip-companion",
            "escape.md",
          ),
        );
        expect((yield* h.read(`${base}/escape.md`))[0]).toBe(404);
        const zip = yield* h.direct(
          "trips/florida/trip-companion",
          `?id=${trip.artifactId}&format=zip`,
        );
        expect([zip.status, zip.headers["content-disposition"]]).toEqual([
          200,
          'attachment; filename="trip-companion.zip"',
        ]);
        const zipGrant = yield* delivery.issueGrant({
          projectId: FAMILY,
          key: trip.key,
          download: true,
        });
        expect(zipGrant.entryFileName).toBe("trip-companion.zip");
        const zipped = yield* h.request("GET", zipGrant.relativeUrl);
        expect(zipped.status).toBe(200);
        const entries = yield* extractZipEntries(new Uint8Array(yield* zipped.arrayBuffer));
        expect(entries.map((entry) => entry.relativePath).toSorted()).toEqual(
          Object.keys(TRIP_SITE_FILES)
            .map((name) => `trip-companion/${name}`)
            .toSorted(),
        );

        yield* service.unarchive({ projectId: FAMILY, key: note.key, actor: PATRICK });
        expect(yield* h.read(archivedGrant)).toEqual([404, "Not Found"]);
        expect(
          yield* h.read("/api/artifacts/direct/family/notes/archived.md", h.reader.token),
        ).toEqual([200, "# Archived\n"]);
        yield* service.delete({ projectId: FAMILY, key: trip.key, actor: PATRICK });
        expect((yield* h.request("GET", `${base}/index.html`)).status).toBe(404);
      }),
    ),
  );
});

describe("grants across archive, restore, and delete", () => {
  it.effect("archive and restore revoke every earlier file grant, even back at the same path", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const note = yield* service.create({
          projectId: FAMILY,
          path: "notes/cycle.md",
          content: "# Cycle\n",
          actor: PATRICK,
        });
        const grants = (label: string) =>
          Effect.gen(function* () {
            const working = yield* delivery.issueGrant({ projectId: FAMILY, key: note.key });
            const revision = yield* delivery.issueGrant({
              projectId: FAMILY,
              key: note.key,
              revision: note.revision,
            });
            return [
              { label: `${label} working`, url: working.relativeUrl },
              { label: `${label} revision`, url: revision.relativeUrl },
            ];
          });
        const statuses = (all: ReadonlyArray<{ label: string; url: string }>) =>
          Effect.forEach(all, ({ label, url }) =>
            Effect.map(h.read(url), ([status]) => ({ label, status })),
          );
        const allAt = (all: ReadonlyArray<{ label: string }>, status: number) =>
          all.map(({ label }) => ({ label, status }));

        const active = yield* grants("active");
        expect(yield* statuses(active)).toEqual(allAt(active, 200));
        yield* service.archive({ projectId: FAMILY, key: note.key, actor: PATRICK });
        expect(yield* statuses(active)).toEqual(allAt(active, 404));
        const archived = yield* grants("archived");
        expect(yield* statuses(archived)).toEqual(allAt(archived, 200));

        const restored = yield* service.unarchive({
          projectId: FAMILY,
          key: note.key,
          actor: PATRICK,
        });
        expect(restored.path).toBe("notes/cycle.md");
        expect(yield* statuses([...active, ...archived])).toEqual(
          allAt([...active, ...archived], 404),
        );
        const fresh = yield* grants("restored");
        expect(yield* statuses(fresh)).toEqual(allAt(fresh, 200));

        yield* service.delete({ projectId: FAMILY, key: note.key, actor: PATRICK });
        expect(yield* statuses(fresh)).toEqual(allAt(fresh, 404));
      }),
    ),
  );

  it.effect("archive and restore revoke a site's frame, zip, and revision grants", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const trip = h.library.tripSite;
        const grants = Effect.gen(function* () {
          const frame = yield* delivery.issueGrant({ projectId: FAMILY, key: trip.key });
          const zip = yield* delivery.issueGrant({
            projectId: FAMILY,
            key: trip.key,
            download: true,
          });
          const revision = yield* delivery.issueGrant({
            projectId: FAMILY,
            key: trip.key,
            revision: trip.revision,
          });
          return [
            `${h.grantBase(frame.relativeUrl)}/styles.css`,
            zip.relativeUrl,
            `${h.grantBase(revision.relativeUrl)}/index.html`,
          ];
        });
        const statuses = (urls: ReadonlyArray<string>) =>
          Effect.forEach(urls, (url) => Effect.map(h.request("GET", url), (r) => r.status));

        const active = yield* grants;
        expect(yield* statuses(active)).toEqual([200, 200, 200]);
        yield* service.archive({ projectId: FAMILY, key: trip.key, actor: PATRICK });
        expect(yield* statuses(active)).toEqual([404, 404, 404]);
        const archived = yield* grants;
        expect(yield* statuses(archived)).toEqual([200, 200, 200]);
        yield* service.unarchive({ projectId: FAMILY, key: trip.key, actor: PATRICK });
        expect(yield* statuses([...active, ...archived])).toEqual([404, 404, 404, 404, 404, 404]);
        expect(yield* statuses(yield* grants)).toEqual([200, 200, 200]);
      }),
    ),
  );

  it.effect("deleting an archived artifact revokes its file and revision grants", () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness;
        const service = yield* ArtifactService;
        const delivery = yield* ArtifactDelivery;
        const note = yield* service.create({
          projectId: FAMILY,
          path: "notes/gone.md",
          content: "# Gone\n",
          actor: PATRICK,
        });
        yield* service.archive({ projectId: FAMILY, key: note.key, actor: PATRICK });
        const urls = [
          (yield* delivery.issueGrant({ projectId: FAMILY, key: note.key })).relativeUrl,
          (yield* delivery.issueGrant({
            projectId: FAMILY,
            key: note.key,
            revision: note.revision,
          })).relativeUrl,
        ];
        for (const url of urls) expect((yield* h.read(url))[0]).toBe(200);
        yield* service.delete({ projectId: FAMILY, key: note.key, actor: PATRICK });
        for (const url of urls) expect((yield* h.read(url))[0]).toBe(404);
      }),
    ),
  );

  it.effect(
    "an archived artifact's grants never follow a link to the manifest, Git, or another archive",
    () =>
      run(
        Effect.gen(function* () {
          const h = yield* harness;
          const service = yield* ArtifactService;
          const delivery = yield* ArtifactDelivery;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const create = (file: string) =>
            service.create({
              projectId: FAMILY,
              path: file,
              content: `# ${file}\n`,
              actor: PATRICK,
            });
          const plain = yield* create("notes/plain.md");
          const other = yield* create("notes/other.md");
          assert(plain.artifactId !== null && other.artifactId !== null);
          yield* service.archive({ projectId: FAMILY, key: plain.key, actor: PATRICK });
          yield* service.archive({ projectId: FAMILY, key: other.key, actor: PATRICK });
          const trip = h.library.tripSite;
          assert(trip.artifactId !== null);
          yield* service.archive({ projectId: FAMILY, key: trip.key, actor: PATRICK });
          const fileGrant = (yield* delivery.issueGrant({ projectId: FAMILY, key: plain.key }))
            .relativeUrl;
          const siteBase = h.grantBase(
            (yield* delivery.issueGrant({ projectId: FAMILY, key: trip.key })).relativeUrl,
          );
          expect((yield* h.read(fileGrant))[0]).toBe(200);
          const archiveDir = (id: string) =>
            path.join(h.library.projectDir, ".t3-artifacts", "archive", id);
          const storage = path.join(archiveDir(plain.artifactId), "plain.md");
          const siteDir = path.join(archiveDir(trip.artifactId), "trip-companion");
          const targets = [
            ["meta", path.join(h.library.projectDir, ".t3-artifacts", "meta.json")],
            ["git", path.join(h.library.projectDir, ".git", "HEAD")],
            ["sibling", path.join(archiveDir(other.artifactId), "other.md")],
          ] as const;
          for (const [name, target] of targets) {
            yield* fs.remove(storage);
            yield* fs.symlink(target, storage);
            yield* fs.symlink(target, path.join(siteDir, `${name}.txt`));
            expect({
              name,
              file: (yield* h.read(fileGrant))[0],
              siteFile: (yield* h.read(`${siteBase}/${name}.txt`))[0],
              direct: (yield* h.direct("notes/plain.md", `?id=${plain.artifactId}`)).status,
            }).toEqual({ name, file: 404, siteFile: 404, direct: 400 });
          }
        }),
      ),
  );
});
