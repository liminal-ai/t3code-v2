import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FORK_ARTIFACTS_WS_METHODS } from "@t3tools/contracts/fork/artifacts";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";

import { artifactSummary, makeArtifactsHarness } from "./artifacts.testkit.ts";
import { createForkArtifactsClientFactory } from "./client.ts";
import { toArtifactRequestError } from "./helpers.ts";

const M = FORK_ARTIFACTS_WS_METHODS;
const HOME = EnvironmentId.make("home");
const AWAY = EnvironmentId.make("away");
const READER = EnvironmentId.make("reader");
const PROJECT = ProjectId.make("project-family");
const USER = { kind: "user", label: "User" } as const;

const PLAN = artifactSummary(PROJECT, "notes/plan.md");
const MENU = artifactSummary(PROJECT, "pages/menu.html");

const makeClients = Effect.fn("TestForkArtifacts.makeClients")(function* (
  respond?: Parameters<typeof makeArtifactsHarness>[1],
) {
  const harness = yield* makeArtifactsHarness(
    [
      {
        id: HOME,
        pageSize: 2,
        libraries: {
          [PROJECT]: [PLAN, MENU, artifactSummary(PROJECT, "photos/beach.png")],
        },
      },
      {
        id: AWAY,
        authorization: { _tag: "Dpop", proofSigner: {} } as never,
        libraries: { [PROJECT]: [artifactSummary(PROJECT, "away.md")] },
      },
      {
        id: READER,
        scopes: [AuthOrchestrationReadScope],
        libraries: { [PROJECT]: [PLAN] },
      },
    ],
    respond,
  );
  const clientFor = createForkArtifactsClientFactory({
    runtime: harness.runtime,
    registry: harness.registry,
    getConnection: harness.getConnection,
    fetch: harness.fetch,
  });
  return { harness, clientFor };
});

describe("the artifacts client", () => {
  it.effect("reads every page of a library from its own environment", () =>
    Effect.gen(function* () {
      const { harness, clientFor } = yield* makeClients();
      const home = yield* Effect.promise(() => clientFor(HOME).list(PROJECT));
      const away = yield* Effect.promise(() => clientFor(AWAY).list(PROJECT));
      expect(home.items.map((item) => item.path)).toEqual([
        "notes/plan.md",
        "pages/menu.html",
        "photos/beach.png",
      ]);
      expect(home).toMatchObject({ totalCount: 3, nextCursor: null });
      expect(away.items.map((item) => item.path)).toEqual(["away.md"]);
      expect((yield* harness.callsTo(HOME, M.list)).map(({ input }) => input)).toEqual([
        { projectId: PROJECT, limit: 500 },
        { projectId: PROJECT, limit: 500, cursor: "2" },
      ]);
      expect(yield* harness.callsTo(AWAY, M.list)).toHaveLength(1);
    }),
  );

  it.effect("returns the current revision when a save's revision moved", () =>
    Effect.gen(function* () {
      const { clientFor } = yield* makeClients();
      const refusal = yield* Effect.promise(() =>
        clientFor(HOME)
          .update({
            projectId: PROJECT,
            key: PLAN.key,
            content: "- [ ] b",
            expectedRevision: "rev-0",
            actor: USER,
          })
          .catch(toArtifactRequestError),
      );
      expect(refusal).toMatchObject({ code: "revision_conflict", currentRevision: "rev-1" });
    }),
  );

  it.effect(
    "refuses a write the connection's scopes do not allow before it reaches the server",
    () =>
      Effect.gen(function* () {
        const { harness, clientFor } = yield* makeClients();
        const reader = clientFor(READER);
        const create = yield* Effect.promise(() =>
          reader
            .create({ projectId: PROJECT, path: "new.md", content: "# New", actor: USER })
            .then(() => null, toArtifactRequestError),
        );
        const org = yield* Effect.promise(() =>
          reader.setDefaultGithubOrg("family").then(() => null, toArtifactRequestError),
        );
        expect(create?.cause).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
        expect(org?.cause).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
        expect(yield* harness.callsTo(READER, M.create)).toEqual([]);
        expect((yield* Effect.promise(() => reader.list(PROJECT))).totalCount).toBe(1);
      }),
  );

  it.effect("resolves grants and links against the environment's server", () =>
    Effect.gen(function* () {
      const { clientFor } = yield* makeClients();
      const home = clientFor(HOME);
      expect(
        yield* Effect.promise(() => home.deliveryUrl({ projectId: PROJECT, key: MENU.key })),
      ).toBe(`https://home.example.test/api/artifacts/serve/token-${MENU.key}/pages/menu.html`);
      expect(home.absoluteUrl(PLAN.viewerPath)).toBe(`https://home.example.test${PLAN.viewerPath}`);
      expect(clientFor(EnvironmentId.make("gone")).absoluteUrl(PLAN.viewerPath)).toBeNull();
    }),
  );

  it.effect("reads granted text without a session", () =>
    Effect.gen(function* () {
      const { harness, clientFor } = yield* makeClients((url) =>
        url.endsWith("/missing.css")
          ? new Response("", { status: 404 })
          : new Response("body { color: red }"),
      );
      const home = clientFor(HOME);
      const grant = "https://home.example.test/api/artifacts/serve/token/site/style.css";
      expect(yield* Effect.promise(() => home.readGrantedText(grant))).toBe("body { color: red }");
      expect(harness.fetchCalls).toEqual([{ url: grant, init: { credentials: "omit" } }]);
      const missing = yield* Effect.promise(() =>
        home
          .readGrantedText("https://home.example.test/api/artifacts/serve/token/missing.css")
          .catch(toArtifactRequestError),
      );
      expect(missing).toMatchObject({ code: "not_found" });
    }),
  );

  it.effect("posts an upload over HTTP with the session's bearer, from a Blob or bytes", () =>
    Effect.gen(function* () {
      const uploaded = artifactSummary(PROJECT, "travel/ticket.pdf");
      const { harness, clientFor } = yield* makeClients(() => Response.json(uploaded));
      const home = clientFor(HOME);
      const blob = new Blob(["%PDF"], { type: "application/pdf" });
      expect(
        yield* Effect.promise(() =>
          home.upload({
            projectId: PROJECT,
            path: "travel/ticket.pdf",
            file: blob,
            title: "Ticket",
          }),
        ),
      ).toEqual(uploaded);
      const bytes = new Uint8Array([1, 2, 3]);
      yield* Effect.promise(() =>
        home.upload({
          projectId: PROJECT,
          path: "site",
          file: { type: "", bytes },
          extractZip: true,
        }),
      );
      expect(harness.fetchCalls).toEqual([
        {
          url: "https://home.example.test/api/artifacts/upload?projectId=project-family&path=travel%2Fticket.pdf&title=Ticket",
          init: {
            credentials: "omit",
            method: "POST",
            body: blob,
            headers: { authorization: "Bearer bearer-home", "content-type": "application/pdf" },
          },
        },
        {
          url: "https://home.example.test/api/artifacts/upload?projectId=project-family&path=site&extractZip=1",
          init: {
            credentials: "omit",
            method: "POST",
            body: bytes,
            headers: {
              authorization: "Bearer bearer-home",
              "content-type": "application/octet-stream",
            },
          },
        },
      ]);
      expect(yield* harness.callsTo(HOME, M.create)).toEqual([]);
    }),
  );

  it.effect("sends a T3 Connect upload over RPC as base64, since only the socket can sign", () =>
    Effect.gen(function* () {
      const { harness, clientFor } = yield* makeClients();
      const away = clientFor(AWAY);
      const bytes = new TextEncoder().encode("# Packing");
      yield* Effect.promise(() =>
        away.upload({
          projectId: PROJECT,
          path: "packing.md",
          file: new Blob([bytes], { type: "text/markdown" }),
          description: "For the drive",
        }),
      );
      yield* Effect.promise(() =>
        away.upload({
          projectId: PROJECT,
          path: "site",
          file: { type: "", bytes },
          extractZip: true,
        }),
      );
      expect(harness.fetchCalls).toEqual([]);
      expect((yield* harness.callsTo(AWAY, M.create)).map(({ input }) => input)).toEqual([
        {
          projectId: PROJECT,
          path: "packing.md",
          description: "For the drive",
          content: Base64.encode(bytes),
          encoding: "base64",
          actor: USER,
        },
        { projectId: PROJECT, path: "site", siteZipBase64: Base64.encode(bytes), actor: USER },
      ]);
    }),
  );

  it.effect("refuses a file over 50 MB before sending it", () =>
    Effect.gen(function* () {
      const { harness, clientFor } = yield* makeClients();
      const refusal = yield* Effect.promise(() =>
        clientFor(HOME)
          .upload({
            projectId: PROJECT,
            path: "huge.bin",
            file: { type: "", bytes: new Uint8Array(50 * 1024 * 1024 + 1) },
          })
          .catch(toArtifactRequestError),
      );
      expect(refusal).toMatchObject({ code: "invalid_input" });
      expect(harness.fetchCalls).toEqual([]);
    }),
  );
});

describe("archived artifacts in the client", () => {
  it.effect("lists active artifacts by default, archived ones on request, and archives", () =>
    Effect.gen(function* () {
      const archived = artifactSummary(PROJECT, "old/trip.md", {
        archivedAt: "2026-12-25T00:00:00.000Z",
      });
      const harness = yield* makeArtifactsHarness([
        { id: HOME, libraries: { [PROJECT]: [PLAN, archived] } },
      ]);
      const client = createForkArtifactsClientFactory({
        runtime: harness.runtime,
        registry: harness.registry,
        getConnection: harness.getConnection,
        fetch: harness.fetch,
      })(HOME);
      const paths = (status?: "archived" | "all") =>
        Effect.promise(() => client.list(PROJECT, status === undefined ? {} : { status })).pipe(
          Effect.map((page) => page.items.map((item) => item.path)),
        );
      expect(yield* paths()).toEqual(["notes/plan.md"]);
      expect(yield* paths("archived")).toEqual(["old/trip.md"]);
      expect(yield* paths("all")).toEqual(["notes/plan.md", "old/trip.md"]);
      expect((yield* harness.callsTo(HOME, M.list)).map(({ input }) => input.status)).toEqual([
        undefined,
        "archived",
        "all",
      ]);

      const nowArchived = yield* Effect.promise(() =>
        client.archive({ projectId: PROJECT, key: PLAN.key, actor: USER }),
      );
      expect(nowArchived.archivedAt).toBeDefined();
      expect(yield* paths()).toEqual([]);
      const restored = yield* Effect.promise(() =>
        client.unarchive({
          projectId: PROJECT,
          key: archived.key,
          toPath: "notes/plan.md",
          actor: USER,
        }),
      );
      expect([restored.path, restored.archivedAt]).toEqual(["notes/plan.md", undefined]);
      expect(yield* paths()).toEqual(["notes/plan.md"]);
      expect((yield* harness.callsTo(HOME, M.unarchive))[0]?.input).toMatchObject({
        key: archived.key,
        toPath: "notes/plan.md",
      });
    }),
  );
});
