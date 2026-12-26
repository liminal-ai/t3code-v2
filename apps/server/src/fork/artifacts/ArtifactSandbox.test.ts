import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { chromium, type Frame, type Page } from "playwright-core";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerHttp from "../../http.ts";
import { ArtifactDelivery } from "./ArtifactDelivery.ts";
import * as ArtifactRoutes from "./ArtifactRoutes.ts";
import {
  SECRET_MARKER,
  makeArtifactStackLayer,
  seedTripLibrary,
  serveForTest,
} from "./Artifacts.testkit.ts";

const FAMILY = ProjectId.make("family");
const SITE_DIRECT = "/api/artifacts/direct/family/trips/florida/trip-companion";
const SECRET_DIRECT = "/api/artifacts/direct/family/trips/florida/sibling-secret.md";
const STANDALONE_DIRECT = "/api/artifacts/direct/family/notes/standalone.html";
const SERVE_URL = /\/api\/artifacts\/serve\/[^/]+\/index\.html$/;
const RENDERED_STOPS = ["Stop: Everglades (Mon)", "Stop: Key West (Tue)"];

// Stands in for T3's own page: it holds a cookie and storage, and embeds the artifact.
const HOST_PAGE = `<!doctype html>
<html>
  <head><title>T3 host</title></head>
  <body>
    <script>
      document.cookie = "t3_host_marker=${SECRET_MARKER}; path=/";
      localStorage.setItem("t3_secret", "top-secret");
    </script>
    <iframe id="artifact" src="${SITE_DIRECT}" width="800" height="600"></iframe>
  </body>
</html>
`;

const hostRoute = HttpRouter.add(
  "GET",
  "/",
  Effect.succeed(HttpServerResponse.text(HOST_PAGE, { contentType: "text/html" })),
);

interface SandboxReport {
  readonly origin: string;
  readonly cookie: string;
  readonly localStorage: string;
  readonly parentLocalStorage: string;
  readonly parentDocument: string;
  readonly preflighted: { readonly status: number | "rejected"; readonly body: string };
  readonly probes: ReadonlyArray<{
    readonly url: string;
    readonly status: number | "rejected";
    readonly body: string;
  }>;
}

// Evaluated inside the artifact document, so every read and fetch carries its sandboxed origin.
const PROBE_SANDBOX = `(async () => {
  const thrown = (read) => {
    try {
      read();
      return "allowed";
    } catch (error) {
      return error.name;
    }
  };
  const probe = async (url, init) => {
    try {
      const response = await fetch(url, init);
      return { url, status: response.status, body: await response.text() };
    } catch {
      return { url, status: "rejected", body: "" };
    }
  };
  return {
    origin: window.origin,
    cookie: thrown(() => document.cookie),
    localStorage: thrown(() => window.localStorage),
    parentLocalStorage: thrown(() => window.parent.localStorage),
    parentDocument: thrown(() => window.parent.document),
    // A header outside the CORS safelist makes the browser send a preflight first.
    preflighted: await probe("./data/stops.json", { headers: { "If-None-Match": '"stale"' } }),
    probes: await Promise.all(
      [
        "../sibling-secret.md",
        "../other-site/secret.json",
        "./..%2Fsibling-secret.md",
        ".git/HEAD",
        ".t3-artifacts/meta.json",
        "./leak.md",
        ${JSON.stringify(SECRET_DIRECT)},
      ].map((url) => probe(url)),
    ),
  };
})()`;

const FETCH_SIBLING = `fetch("./sibling-secret.md").then(async (response) => ({
  status: response.status,
  body: await response.text(),
}))`;

const expectNoEscape = (report: SandboxReport, directProbe: number | "rejected") => {
  expect(report.origin).toBe("null");
  expect(report.cookie).toBe("SecurityError");
  expect(report.localStorage).toBe("SecurityError");
  expect(report.preflighted.status).toBe(200);
  expect(report.preflighted.body).toContain("Everglades");
  for (const probe of report.probes) {
    expect({ url: probe.url, leaked: probe.body.includes(SECRET_MARKER) }).toEqual({
      url: probe.url,
      leaked: false,
    });
  }
  expect(report.probes.map((probe) => [probe.url, probe.status])).toEqual([
    ["../sibling-secret.md", 404],
    ["../other-site/secret.json", 404],
    ["./..%2Fsibling-secret.md", 404],
    [".git/HEAD", 404],
    [".t3-artifacts/meta.json", 404],
    ["./leak.md", 404],
    [SECRET_DIRECT, directProbe],
  ]);
};

const renderedStops = async (frame: Page | Frame) => {
  await frame.waitForSelector("body[data-ready=true]");
  return frame.locator("#stops li").allTextContents();
};

const MODES = [
  // Without a dev server every API answer gets wildcard CORS, so the 401 is readable.
  { mode: "production", devUrl: undefined, directProbe: 401 as const },
  // Dev CORS admits only the dev origins, so the browser drops the "null" origin's answer.
  { mode: "dev CORS", devUrl: new URL("http://localhost:5173"), directProbe: "rejected" as const },
];

describe("artifact sandbox in real Chromium", () => {
  it.effect.each(MODES)(
    "$mode: a site runs its modules and data under an opaque origin that reaches nothing else",
    ({ devUrl, directProbe }) =>
      Effect.gen(function* () {
        const { origin } = yield* serveForTest(
          Layer.mergeAll(ArtifactRoutes.layer, hostRoute, ServerHttp.layerBrowserApiCors),
        );
        yield* seedTripLibrary(FAMILY);
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const session = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });

        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (launched) => Effect.promise(() => launched.close()),
        );
        const page = yield* Effect.promise(async () => {
          const context = await browser.newContext();
          await context.addCookies([
            { name: sessions.cookieName, value: session.token, url: origin, httpOnly: true },
          ]);
          return context.newPage();
        });

        const topLevel = yield* Effect.promise(async () => {
          const response = await page.goto(`${origin}${SITE_DIRECT}`);
          const redirect = response?.request().redirectedFrom();
          return {
            redirectedFrom: redirect?.url(),
            redirectStatus: (await redirect?.response())?.status(),
            finalUrl: page.url(),
            finalCsp: response?.headers()["content-security-policy"],
            stops: await renderedStops(page),
            report: await page.evaluate<SandboxReport>(PROBE_SANDBOX),
          };
        });
        expect(topLevel.redirectedFrom).toBe(`${origin}${SITE_DIRECT}`);
        expect(topLevel.redirectStatus).toBe(302);
        expect(topLevel.finalUrl).toMatch(SERVE_URL);
        expect(topLevel.stops).toEqual(RENDERED_STOPS);
        expectNoEscape(topLevel.report, directProbe);
        expect(topLevel.finalCsp).toBe(
          "sandbox allow-scripts allow-forms allow-popups allow-downloads",
        );

        const embedded = yield* Effect.promise(async () => {
          await page.goto(`${origin}/`);
          const frame = await (await page.waitForSelector("iframe#artifact")).contentFrame();
          if (frame === null) throw new Error("The artifact iframe has no frame.");
          await frame.waitForURL(SERVE_URL);
          return {
            frameUrl: frame.url(),
            stops: await renderedStops(frame),
            report: await frame.evaluate<SandboxReport>(PROBE_SANDBOX),
            hostSecret: await page.evaluate<string | null>(`localStorage.getItem("t3_secret")`),
          };
        });
        expect(embedded.frameUrl).toMatch(SERVE_URL);
        expect(embedded.stops).toEqual(RENDERED_STOPS);
        expectNoEscape(embedded.report, directProbe);
        expect(embedded.report.parentLocalStorage).toBe("SecurityError");
        expect(embedded.report.parentDocument).toBe("SecurityError");
        expect(embedded.hostSecret).toBe("top-secret");

        const standalone = yield* Effect.promise(async () => {
          await page.goto(`${origin}${STANDALONE_DIRECT}`);
          return {
            url: page.url(),
            note: await page.locator("#note").textContent(),
            origin: await page.evaluate<string>("window.origin"),
            sibling: await page.evaluate<{ readonly status: number; readonly body: string }>(
              FETCH_SIBLING,
            ),
          };
        });
        expect(standalone.url).toMatch(/\/api\/artifacts\/serve\/[^/]+\/standalone\.html$/);
        expect(standalone.note).toBe("Standalone note");
        expect(standalone.origin).toBe("null");
        expect(standalone.sibling.status).toBe(404);
        expect(standalone.sibling.body).not.toContain(SECRET_MARKER);
      }).pipe(Effect.provide(makeArtifactStackLayer({ devUrl }))),
  );

  it.effect("a site in an mcp:<uuid> project renders from its grant and reaches nothing else", () =>
    Effect.gen(function* () {
      const mcpProject = ProjectId.make("mcp:6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b");
      const { origin } = yield* serveForTest(
        Layer.mergeAll(ArtifactRoutes.layer, ServerHttp.layerBrowserApiCors),
      );
      const { tripSite } = yield* seedTripLibrary(mcpProject);
      const delivery = yield* ArtifactDelivery;
      const grant = yield* delivery.issueGrant({ projectId: mcpProject, key: tripSite.key });
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const session = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });

      const browser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ headless: true })),
        (launched) => Effect.promise(() => launched.close()),
      );
      const result = yield* Effect.promise(async () => {
        const context = await browser.newContext();
        await context.addCookies([
          { name: sessions.cookieName, value: session.token, url: origin, httpOnly: true },
        ]);
        const page = await context.newPage();
        const response = await page.goto(`${origin}${grant.relativeUrl}`);
        const fromGrant = {
          url: page.url(),
          csp: response?.headers()["content-security-policy"],
          stops: await renderedStops(page),
          report: await page.evaluate<SandboxReport>(PROBE_SANDBOX),
        };
        await page.goto(`${origin}${tripSite.directPath}`);
        return { fromGrant, fromDirect: { url: page.url(), stops: await renderedStops(page) } };
      });
      expect(tripSite.directPath).toContain("/api/artifacts/direct/mcp%3A");
      expect(result.fromGrant.url).toMatch(SERVE_URL);
      expect(result.fromGrant.csp).toBe(
        "sandbox allow-scripts allow-forms allow-popups allow-downloads",
      );
      expect(result.fromGrant.stops).toEqual(RENDERED_STOPS);
      expectNoEscape(result.fromGrant.report, 401);
      expect(result.fromDirect.url).toMatch(SERVE_URL);
      expect(result.fromDirect.stops).toEqual(RENDERED_STOPS);
    }).pipe(Effect.provide(makeArtifactStackLayer())),
  );
});
