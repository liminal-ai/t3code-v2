import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_ARTIFACTS_WS_METHODS,
  type ArtifactPresentEvent,
} from "@t3tools/contracts/fork/artifacts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import {
  artifactSummary,
  makeArtifactsHarness,
  type ArtifactsEnvironmentFixture,
} from "./artifacts.testkit.ts";
import { createForkArtifactsEnvironmentAtoms } from "./state.ts";

const M = FORK_ARTIFACTS_WS_METHODS;
const HOME = EnvironmentId.make("home");
const AWAY = EnvironmentId.make("away");
const FAMILY = ProjectId.make("project-family");
const WORK = ProjectId.make("project-work");

/** A presentation `follow` sends itself to learn the client has handled what came before. */
const CAUGHT_UP = ThreadId.make("thread-caught-up");

const present: ArtifactPresentEvent = {
  type: "present",
  projectId: FAMILY,
  threadId: ThreadId.make("thread-patrick"),
  artifactKey: "art_travel_drive_md",
  path: "travel/drive.md",
  title: "Drive itinerary",
  kind: "markdown",
  presentedBy: { kind: "agent", label: "Patrick" },
  requestedAt: "2026-12-24T12:00:00.000Z",
};

const makeState = Effect.fn("TestForkArtifacts.makeState")(function* (
  home: Omit<ArtifactsEnvironmentFixture, "id" | "libraries"> = {},
) {
  const harness = yield* makeArtifactsHarness([
    {
      ...home,
      id: HOME,
      libraries: {
        [FAMILY]: [
          artifactSummary(FAMILY, "notes/plan.md"),
          artifactSummary(FAMILY, "pages/menu.html"),
          artifactSummary(FAMILY, "photos/beach.png"),
        ],
        [WORK]: [artifactSummary(WORK, "roadmap.md")],
      },
    },
    { id: AWAY, libraries: { [FAMILY]: [artifactSummary(FAMILY, "away.md")] } },
  ]);
  const presented: Array<{ environmentId: EnvironmentId; event: ArtifactPresentEvent }> = [];
  const caughtUp = new Map<EnvironmentId, Deferred.Deferred<void>>();
  const atoms = createForkArtifactsEnvironmentAtoms(harness.runtime, harness.registry, {
    getConnection: harness.getConnection,
    fetch: harness.fetch,
    onPresent: (environmentId, event) => {
      if (event.threadId === CAUGHT_UP) {
        const done = caughtUp.get(environmentId);
        if (done !== undefined) Deferred.doneUnsafe(done, Exit.void);
        return;
      }
      presented.push({ environmentId, event });
    },
  });
  const { registry } = harness;
  const mount = <A>(atom: Atom.Atom<A>) =>
    Effect.acquireRelease(
      Effect.sync(() => registry.mount(atom)),
      (unmount) => Effect.sync(unmount),
    );
  const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
  const libraryReads = (environmentId: EnvironmentId, projectId: ProjectId) =>
    harness
      .callsTo(environmentId, M.list)
      .pipe(
        Effect.map((calls) => calls.filter(({ input }) => input.projectId === projectId).length),
      );
  /** Waits until the client has handled every event the server sent so far. */
  const caughtUpWith = Effect.fn("TestForkArtifacts.caughtUpWith")(function* (
    environmentId: EnvironmentId,
  ) {
    const done = yield* Deferred.make<void>();
    caughtUp.set(environmentId, done);
    yield* harness.emit(environmentId, { ...present, threadId: CAUGHT_UP });
    yield* Deferred.await(done);
  });
  /** Mounts the environment's events, waits for its stream to open, and for `ready` to land. */
  const follow = Effect.fn("TestForkArtifacts.follow")(function* (environmentId: EnvironmentId) {
    yield* mount(atoms.events(environmentId));
    yield* harness.subscribed(environmentId);
    yield* caughtUpWith(environmentId);
  });
  return {
    harness,
    atoms,
    registry,
    presented,
    mount,
    read,
    libraryReads,
    follow,
    caughtUpWith,
  };
});

describe("fork artifacts environment atoms", () => {
  it.effect("keeps each environment's and project's library apart", () =>
    Effect.gen(function* () {
      const { atoms, read } = yield* makeState();
      const paths = (library: { readonly items: ReadonlyArray<{ readonly path: string }> }) =>
        library.items.map((item) => item.path);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toEqual([
        "notes/plan.md",
        "pages/menu.html",
        "photos/beach.png",
      ]);
      expect(paths(yield* read(atoms.library(HOME, WORK)))).toEqual(["roadmap.md"]);
      expect(paths(yield* read(atoms.library(AWAY, FAMILY)))).toEqual(["away.md"]);
    }),
  );

  it.effect("opens a document with its content, and a page with a short-lived frame URL", () =>
    Effect.gen(function* () {
      const { atoms, read } = yield* makeState();
      expect(yield* read(atoms.view(HOME, FAMILY, "art_notes_plan_md", null))).toMatchObject({
        read: { content: "# notes/plan.md" },
        frameUrl: null,
      });
      const page = yield* read(atoms.view(HOME, FAMILY, "art_pages_menu_html", null));
      expect(page.read.content).toBe("# pages/menu.html");
      expect(page.frameUrl).toBe(
        "https://home.example.test/api/artifacts/serve/token-art_pages_menu_html/pages/menu.html",
      );
      const photo = yield* read(atoms.view(HOME, FAMILY, "art_photos_beach_png", null));
      expect(photo.read.content).toBeUndefined();
      expect(photo.frameUrl).toContain("/serve/");
    }),
  );

  it.effect("reads only the changed project's library again on a change event", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads, follow } = yield* makeState();
      yield* follow(HOME);
      yield* follow(AWAY);
      yield* mount(atoms.library(HOME, FAMILY));
      yield* mount(atoms.library(HOME, WORK));
      yield* mount(atoms.library(AWAY, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(HOME, WORK));
      yield* read(atoms.library(AWAY, FAMILY));

      yield* harness.emit(HOME, { type: "changed", projectId: FAMILY, reason: "created" });
      yield* harness.awaitCalls(HOME, M.list, 3);
      expect(yield* libraryReads(HOME, FAMILY)).toBe(2);
      expect(yield* libraryReads(HOME, WORK)).toBe(1);
      expect(yield* libraryReads(AWAY, FAMILY)).toBe(1);
    }),
  );

  it.effect("hands a presentation to the app with its environment", () =>
    Effect.gen(function* () {
      const { harness, atoms, presented, mount, read, follow } = yield* makeState();
      yield* follow(AWAY);
      yield* mount(atoms.library(AWAY, FAMILY));
      yield* read(atoms.library(AWAY, FAMILY));
      yield* harness.emit(AWAY, present);
      yield* harness.emit(AWAY, { type: "changed", projectId: FAMILY, reason: "updated" });
      // Events arrive in order, so the change landing means the presentation did.
      yield* harness.awaitCalls(AWAY, M.list, 2);
      expect(presented).toEqual([{ environmentId: AWAY, event: present }]);
    }),
  );

  it.effect("reads an environment's libraries again on its first session and on reconnect", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads, follow } = yield* makeState();
      yield* mount(atoms.library(HOME, FAMILY));
      yield* mount(atoms.library(HOME, WORK));
      yield* mount(atoms.library(AWAY, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(HOME, WORK));
      yield* read(atoms.library(AWAY, FAMILY));
      // Read before the stream listened, so a change in between would be lost without a read on
      // `ready`.
      yield* follow(HOME);
      yield* harness.awaitCalls(HOME, M.list, 4);
      expect(yield* libraryReads(HOME, FAMILY)).toBe(2);
      expect(yield* libraryReads(HOME, WORK)).toBe(2);
      expect(yield* libraryReads(AWAY, FAMILY)).toBe(1);

      yield* harness.reconnect(HOME);
      yield* harness.subscribed(HOME);
      yield* harness.awaitCalls(HOME, M.list, 6);
      expect(yield* libraryReads(HOME, FAMILY)).toBe(3);
      expect(yield* libraryReads(HOME, WORK)).toBe(3);
      expect(yield* libraryReads(AWAY, FAMILY)).toBe(1);
    }),
  );

  it.effect("drops a forgotten environment's client and reads, and keeps the others", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState();
      yield* mount(atoms.library(HOME, FAMILY));
      yield* mount(atoms.library(AWAY, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(AWAY, FAMILY));
      const home = atoms.clientFor(HOME);
      const away = atoms.clientFor(AWAY);
      expect(atoms.clientFor(HOME)).toBe(home);

      atoms.clearEnvironment(HOME);
      expect(atoms.clientFor(HOME)).not.toBe(home);
      expect(atoms.clientFor(AWAY)).toBe(away);
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(yield* libraryReads(HOME, FAMILY)).toBe(2);
      expect(yield* libraryReads(AWAY, FAMILY)).toBe(1);
    }),
  );

  it.effect("keeps a mounted library live after its environment is cleared", () =>
    Effect.gen(function* () {
      const { harness, atoms, registry, mount, read, libraryReads, follow } = yield* makeState();
      const paths = (library: { readonly items: ReadonlyArray<{ readonly path: string }> }) =>
        library.items.map((item) => item.path);
      yield* mount(atoms.library(HOME, FAMILY));
      yield* mount(atoms.library(AWAY, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(AWAY, FAMILY));
      const evicted = atoms.clientFor(HOME);
      let evictedLists = 0;
      const evictedList = evicted.list;
      (evicted as { list: typeof evictedList }).list = (projectId) => {
        evictedLists += 1;
        return evictedList(projectId);
      };

      atoms.clearEnvironment(HOME);
      yield* harness.awaitCalls(HOME, M.list, 2);
      yield* read(atoms.library(HOME, FAMILY));
      expect(evictedLists).toBe(0);
      expect(atoms.clientFor(HOME)).not.toBe(evicted);
      expect(yield* libraryReads(AWAY, FAMILY)).toBe(1);

      yield* Effect.promise(() =>
        atoms.clientFor(HOME).create({
          projectId: FAMILY,
          path: "notes/new.md",
          content: "hi",
          actor: { kind: "user", label: "User" },
        }),
      );
      atoms.handleEvent(registry, HOME, { type: "changed", projectId: FAMILY, reason: "created" });
      yield* harness.awaitCalls(HOME, M.list, 3);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/new.md");

      atoms.refreshProject(registry, HOME, FAMILY);
      yield* harness.awaitCalls(HOME, M.list, 4);

      yield* follow(HOME);
      yield* harness.awaitCalls(HOME, M.list, 5);
      yield* harness.reconnect(HOME);
      yield* harness.subscribed(HOME);
      yield* harness.awaitCalls(HOME, M.list, 6);
      expect(yield* libraryReads(HOME, FAMILY)).toBe(6);
      expect(yield* libraryReads(AWAY, FAMILY)).toBe(1);
    }),
  );
});

describe("the archived library", () => {
  it.effect("lists archived artifacts and reads again with the library on every change", () =>
    Effect.gen(function* () {
      const harness = yield* makeArtifactsHarness([
        {
          id: HOME,
          libraries: {
            [FAMILY]: [
              artifactSummary(FAMILY, "notes/plan.md"),
              artifactSummary(FAMILY, "old/drive.md", { archivedAt: "2026-12-25T00:00:00.000Z" }),
            ],
          },
        },
      ]);
      const atoms = createForkArtifactsEnvironmentAtoms(harness.runtime, harness.registry, {
        getConnection: harness.getConnection,
        fetch: harness.fetch,
        onPresent: () => {},
      });
      const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
        AtomRegistry.getResult(harness.registry, atom, { suspendOnWaiting: true });
      const paths = (library: { readonly items: ReadonlyArray<{ readonly path: string }> }) =>
        library.items.map((item) => item.path);
      yield* Effect.acquireRelease(
        Effect.sync(() => harness.registry.mount(atoms.events(HOME))),
        (unmount) => Effect.sync(unmount),
      );
      yield* harness.subscribed(HOME);
      yield* Effect.acquireRelease(
        Effect.sync(() => [
          harness.registry.mount(atoms.library(HOME, FAMILY)),
          harness.registry.mount(atoms.archivedLibrary(HOME, FAMILY)),
        ]),
        (unmounts) => Effect.sync(() => unmounts.forEach((unmount) => unmount())),
      );
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toEqual(["notes/plan.md"]);
      expect(paths(yield* read(atoms.archivedLibrary(HOME, FAMILY)))).toEqual(["old/drive.md"]);

      yield* harness.emit(HOME, { type: "changed", projectId: FAMILY, reason: "archived" });
      yield* harness.awaitCalls(HOME, M.list, 4);
      expect(
        (yield* harness.callsTo(HOME, M.list))
          .map(({ input }) => input.status ?? "active")
          .toSorted(),
      ).toEqual(["active", "active", "archived", "archived"]);
    }),
  );
});

const paths = (library: { readonly items: ReadonlyArray<{ readonly path: string }> }) =>
  library.items.map((item) => item.path);

/** Moves the test clock until `done` settles, for a resubscribe that waits out a retry delay. */
const advanceUntil = <A, E>(done: Effect.Effect<A, E>) =>
  Effect.raceFirst(
    done,
    Effect.forever(TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow))),
  );

const settle = Effect.repeat(Effect.yieldNow, { times: 20 });

const subscribeInputs = (
  harness: Effect.Success<ReturnType<typeof makeArtifactsHarness>>,
  environmentId: EnvironmentId,
) =>
  harness
    .callsTo(environmentId, M.subscribe)
    .pipe(Effect.map((calls) => calls.map(({ input }) => input)));

describe.each([
  { server: "a server that sends ready", supportsSubscribeReady: true },
  { server: "an older server", supportsSubscribeReady: false },
])("recovering the libraries read so far, from $server", ({ supportsSubscribeReady }) => {
  it.effect("loads a library that failed before the first session once it connects", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState({
        connected: false,
        supportsSubscribeReady,
      });
      yield* mount(atoms.library(HOME, FAMILY));
      yield* mount(atoms.archivedLibrary(HOME, FAMILY));
      yield* mount(atoms.events(HOME));
      expect(Exit.isFailure(yield* Effect.exit(read(atoms.library(HOME, FAMILY))))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(read(atoms.archivedLibrary(HOME, FAMILY))))).toBe(
        true,
      );
      expect(yield* libraryReads(HOME, FAMILY)).toBe(0);

      yield* harness.connect(HOME);
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toEqual([
        "notes/plan.md",
        "pages/menu.html",
        "photos/beach.png",
      ]);
      expect((yield* read(atoms.archivedLibrary(HOME, FAMILY))).items).toEqual([]);
      expect(yield* subscribeInputs(harness, HOME)).toEqual([
        supportsSubscribeReady ? { includeReady: true } : {},
      ]);
    }),
  );

  it.effect("sees a change made after a read and before the stream listened", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, follow } = yield* makeState({
        supportsSubscribeReady,
      });
      yield* mount(atoms.library(HOME, FAMILY));
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).not.toContain("notes/gap.md");
      yield* harness.createOnServer(HOME, FAMILY, "notes/gap.md");

      yield* follow(HOME);
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/gap.md");
    }),
  );

  it.effect("sees a change made while the stream was down on the same session", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, follow } = yield* makeState({
        supportsSubscribeReady,
      });
      yield* follow(HOME);
      yield* mount(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));

      yield* harness.failSubscriptions(HOME);
      yield* settle;
      yield* harness.createOnServer(HOME, FAMILY, "notes/gap.md");
      yield* advanceUntil(harness.awaitListening(HOME, 2));
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/gap.md");
      expect((yield* subscribeInputs(harness, HOME)).length).toBe(2);
    }),
  );

  it.effect("sees a change made between sessions", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, follow } = yield* makeState({
        supportsSubscribeReady,
      });
      yield* follow(HOME);
      yield* mount(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));

      yield* harness.disconnect(HOME);
      yield* harness.createOnServer(HOME, FAMILY, "notes/gap.md");
      yield* harness.connect(HOME);
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/gap.md");
    }),
  );
});

describe("reading on ready", () => {
  it.effect("waits for the server to listen, not for the attempt to start", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState();
      yield* mount(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));
      const release = yield* harness.holdSubscribes(HOME);

      yield* mount(atoms.events(HOME));
      yield* harness.awaitCalls(HOME, M.subscribe, 1);
      // The attempt has started, but the server is not listening, so this change goes unheard.
      yield* harness.createOnServer(HOME, FAMILY, "notes/gap.md");
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);

      yield* release;
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/gap.md");
      expect(yield* subscribeInputs(harness, HOME)).toEqual([{ includeReady: true }]);
    }),
  );

  it.effect("reads a library opened while the subscribe is opening once, after ready", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState();
      const release = yield* harness.holdSubscribes(HOME);
      yield* mount(atoms.events(HOME));
      yield* harness.awaitCalls(HOME, M.subscribe, 1);

      // A cold load: the Thread Details row or a chip mounts while the subscribe is in flight.
      yield* mount(atoms.library(HOME, FAMILY));
      yield* harness.createOnServer(HOME, FAMILY, "notes/gap.md");
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(0);

      yield* release;
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/gap.md");
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);
    }),
  );

  it.effect("ignores a ready left over from a session that was replaced", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState();
      const releaseFirst = yield* harness.holdSubscribes(HOME);
      yield* mount(atoms.events(HOME));
      yield* harness.awaitCalls(HOME, M.subscribe, 1);

      // The first session's `ready` reaches the client, which is busy until after the switch.
      const delivery = yield* harness.pauseDelivery(HOME);
      yield* releaseFirst;
      yield* delivery.paused;
      const releaseSecond = yield* harness.holdSubscribes(HOME);
      yield* harness.reconnect(HOME);
      yield* harness.awaitCalls(HOME, M.subscribe, 2);

      // Opened while the second session's subscribe is opening, so it waits for that `ready`.
      yield* mount(atoms.library(HOME, FAMILY));
      yield* harness.createOnServer(HOME, FAMILY, "notes/gap.md");
      yield* delivery.resume;
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(0);

      yield* releaseSecond;
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/gap.md");
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);
    }),
  );

  it.effect("lets a waiting read go when the subscribe fails before ready", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState();
      const release = yield* harness.holdSubscribes(HOME);
      yield* mount(atoms.events(HOME));
      yield* harness.awaitCalls(HOME, M.subscribe, 1);
      yield* mount(atoms.library(HOME, FAMILY));
      yield* harness.failNextSubscribes(HOME, 1);
      yield* harness.failLists(HOME, true);

      yield* release;
      // The read goes ahead rather than hanging, and fails while the server cannot list.
      expect(Exit.isFailure(yield* Effect.exit(read(atoms.library(HOME, FAMILY))))).toBe(true);
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);

      // It read while nothing listened, so the resubscribe's `ready` reads it again.
      yield* harness.failLists(HOME, false);
      yield* advanceUntil(harness.awaitListening(HOME, 1));
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/plan.md");
      expect(yield* libraryReads(HOME, FAMILY)).toBe(2);
    }),
  );

  it.effect("reads nothing when the attempt is interrupted while its config loads", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads } = yield* makeState({
        interruptsInitialConfig: true,
      });
      yield* mount(atoms.library(HOME, FAMILY));
      yield* read(atoms.library(HOME, FAMILY));
      yield* mount(atoms.events(HOME));
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);
      expect(yield* subscribeInputs(harness, HOME)).toEqual([]);
    }),
  );

  it.effect("reads nothing on ready before any library is read, then once per library", () =>
    Effect.gen(function* () {
      const { harness, atoms, mount, read, libraryReads, follow } = yield* makeState();
      yield* follow(HOME);
      yield* settle;
      expect((yield* harness.callsTo(HOME, M.list)).length).toBe(0);

      yield* mount(atoms.library(HOME, FAMILY));
      yield* mount(atoms.library(HOME, FAMILY));
      yield* Effect.all([read(atoms.library(HOME, FAMILY)), read(atoms.library(HOME, FAMILY))]);
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);
    }),
  );

  it.effect("leaves a failed read failed until something asks for it again", () =>
    Effect.gen(function* () {
      const { harness, atoms, registry, mount, read, libraryReads, follow } = yield* makeState();
      yield* follow(HOME);
      yield* harness.failLists(HOME, true);
      yield* mount(atoms.library(HOME, FAMILY));
      expect(Exit.isFailure(yield* Effect.exit(read(atoms.library(HOME, FAMILY))))).toBe(true);
      yield* TestClock.adjust("30 minutes");
      yield* settle;
      expect(yield* libraryReads(HOME, FAMILY)).toBe(1);

      yield* harness.failLists(HOME, false);
      atoms.refreshProject(registry, HOME, FAMILY);
      yield* harness.awaitCalls(HOME, M.list, 2);
      expect(paths(yield* read(atoms.library(HOME, FAMILY)))).toContain("notes/plan.md");
    }),
  );
});
