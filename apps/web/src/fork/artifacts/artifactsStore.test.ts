import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactPresentEvent } from "@t3tools/contracts/fork/artifacts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createFakeArtifactsClient,
  TEST_ENVIRONMENT_ID,
  TEST_PROJECT_ID,
} from "./artifacts.testkit";
import {
  artifactViewAtom,
  canPresent,
  closeArtifacts,
  handleArtifactEvent,
  libraryAtom,
  openArtifacts,
  presentArtifact,
  provideArtifactsClient,
  resetArtifactsStore,
  setForegroundThread,
  useArtifactsStore,
} from "./artifactsStore";

const PATRICK = ThreadId.make("thread-patrick");
const GROCERIES = ThreadId.make("thread-groceries");
const OTHER_ENVIRONMENT = EnvironmentId.make("environment-other");

const present = (threadId = PATRICK): ArtifactPresentEvent => ({
  type: "present",
  projectId: TEST_PROJECT_ID,
  threadId,
  artifactKey: "art_travel_drive_md",
  path: "travel/drive.md",
  title: "Drive itinerary",
  kind: "markdown",
  presentedBy: { kind: "agent", label: "Patrick" },
  requestedAt: "2026-12-24T12:00:00.000Z",
});

afterEach(() => resetArtifactsStore());

async function settled<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
): Promise<A> {
  await expect
    .poll(() => {
      const result = registry.get(atom);
      return AsyncResult.isSuccess(result) && !result.waiting;
    })
    .toBe(true);
  return (registry.get(atom) as AsyncResult.Success<A, unknown>).value;
}

describe("artifact_show presentation", () => {
  it("opens only over the visible thread on screen, and never over an open library", () => {
    const onPatrick = {
      open: false,
      foregroundThread: { environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK },
    };
    expect(canPresent(onPatrick, TEST_ENVIRONMENT_ID, present(), true)).toBe(true);
    expect(canPresent(onPatrick, TEST_ENVIRONMENT_ID, present(), false)).toBe(false);
    expect(canPresent(onPatrick, TEST_ENVIRONMENT_ID, present(GROCERIES), true)).toBe(false);
    expect(canPresent(onPatrick, OTHER_ENVIRONMENT, present(), true)).toBe(false);
    expect(canPresent({ ...onPatrick, open: true }, TEST_ENVIRONMENT_ID, present(), true)).toBe(
      false,
    );
    expect(
      canPresent({ open: false, foregroundThread: null }, TEST_ENVIRONMENT_ID, present(), true),
    ).toBe(false);
  });

  it("opens the presented artifact with who showed it", () => {
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK });
    expect(presentArtifact(TEST_ENVIRONMENT_ID, present())).toBe(true);
    expect(useArtifactsStore.getState()).toMatchObject({
      open: true,
      target: {
        environmentId: TEST_ENVIRONMENT_ID,
        projectId: TEST_PROJECT_ID,
        threadId: PATRICK,
        artifactKey: "art_travel_drive_md",
        presentedBy: "Patrick",
      },
    });
  });

  it("drops a presentation made while away, so nothing pops up on return", () => {
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: GROCERIES });
    expect(presentArtifact(TEST_ENVIRONMENT_ID, present())).toBe(false);
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK });
    expect(useArtifactsStore.getState().open).toBe(false);
    expect(useArtifactsStore.getState().target).toBeNull();
  });

  it("keeps the library the user has open when an agent presents something else", () => {
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK });
    openArtifacts({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId: TEST_PROJECT_ID,
      projectName: "Family",
      threadId: PATRICK,
      threadTitle: "Patrick",
      artifactKey: "art_groceries_md",
      presentedBy: null,
    });
    const session = useArtifactsStore.getState().session;
    expect(presentArtifact(TEST_ENVIRONMENT_ID, present())).toBe(false);
    expect(useArtifactsStore.getState()).toMatchObject({
      session,
      target: { artifactKey: "art_groceries_md", presentedBy: null },
    });
    closeArtifacts();
    expect(useArtifactsStore.getState().open).toBe(false);
  });
});

describe("live library data", () => {
  it("reads the library again when the server says it changed", async () => {
    const fake = createFakeArtifactsClient([{ path: "travel/drive.md" }]);
    using _client = provideArtifactsClient(() => fake.client);
    const registry = AtomRegistry.make();
    const atom = libraryAtom(TEST_ENVIRONMENT_ID, TEST_PROJECT_ID);
    const unmount = registry.mount(atom);
    try {
      expect((await settled(registry, atom)).totalCount).toBe(1);
      await fake.client.create({
        projectId: TEST_PROJECT_ID,
        path: "travel/packing.md",
        content: "- [ ] Sunscreen",
        actor: { kind: "agent", label: "Patrick" },
      });
      handleArtifactEvent(registry, TEST_ENVIRONMENT_ID, {
        type: "changed",
        projectId: TEST_PROJECT_ID,
        reason: "created",
      });
      await expect
        .poll(() => {
          const result = registry.get(atom);
          return AsyncResult.isSuccess(result) ? result.value.totalCount : null;
        })
        .toBe(2);
      expect(fake.callsTo("list")).toHaveLength(2);
    } finally {
      unmount();
    }
  });

  it("opens a document with its content, and a page with a short-lived frame URL", async () => {
    const fake = createFakeArtifactsClient([
      { path: "notes/plan.md", content: "# Plan\n\n- [ ] Book" },
      { path: "pages/menu.html", content: "<h1>Menu</h1>" },
      { path: "photos/beach.png" },
    ]);
    using _client = provideArtifactsClient(() => fake.client);
    const registry = AtomRegistry.make();
    const read = async (key: string) => {
      const atom = artifactViewAtom(TEST_ENVIRONMENT_ID, TEST_PROJECT_ID, key, null);
      const unmount = registry.mount(atom);
      try {
        return await settled(registry, atom);
      } finally {
        unmount();
      }
    };
    expect(await read("art_notes_plan_md")).toMatchObject({
      read: { content: "# Plan\n\n- [ ] Book" },
      frameUrl: null,
    });
    const page = await read("art_pages_menu_html");
    expect(page.read.content).toBe("<h1>Menu</h1>");
    expect(page.frameUrl).toContain("/serve/");
    expect((await read("art_photos_beach_png")).read.content).toBeUndefined();
  });
});
