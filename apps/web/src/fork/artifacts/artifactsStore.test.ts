import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactPresentEvent } from "@t3tools/contracts/fork/artifacts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { openArtifactLink } from "./artifactLinkRoute";
import { TEST_ENVIRONMENT_ID, TEST_PROJECT_ID } from "./artifacts.testkit";
import { openArtifactFromHome, type ArtifactsHome } from "./ArtifactsHome";
import {
  closeArtifacts,
  initialLibraryOpen,
  openArtifacts,
  presentArtifact,
  resetArtifactsStore,
  setForegroundThread,
  useArtifactsStore,
} from "./artifactsStore";
import { openGroupArtifacts } from "./openFromApp";

const PATRICK = ThreadId.make("thread-patrick");
const GROCERIES = ThreadId.make("thread-groceries");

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

describe("artifact_show presentation", () => {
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

describe("how the library opens", () => {
  const home: ArtifactsHome = {
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: TEST_PROJECT_ID,
    projectName: "Family",
    threadId: PATRICK,
    threadTitle: "Patrick",
  };
  const libraryShown = (narrow = false) => {
    const { target } = useArtifactsStore.getState();
    if (target === null) throw new Error("the library did not open");
    return initialLibraryOpen(target, narrow);
  };

  it("focuses on the document an agent shows, a chat link names, or a viewer link opens", () => {
    setForegroundThread({ environmentId: TEST_ENVIRONMENT_ID, threadId: PATRICK });
    presentArtifact(TEST_ENVIRONMENT_ID, present());
    expect(useArtifactsStore.getState().target?.openMode).toBe("focused");
    expect(libraryShown()).toBe(false);

    openArtifactFromHome(home, "art_travel_packing_md");
    expect(useArtifactsStore.getState().target?.openMode).toBe("focused");
    expect(libraryShown()).toBe(false);

    openArtifactLink({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId: TEST_PROJECT_ID,
      projectName: "Family",
      artifactKey: "art_travel_packing_md",
    });
    expect(useArtifactsStore.getState().target?.openMode).toBe("focused");
    expect(libraryShown()).toBe(false);
  });

  it("browses with the library shown from Thread Details and the sidebar", () => {
    openArtifactFromHome(home, null);
    expect(useArtifactsStore.getState().target?.openMode).toBe("browse");
    expect(libraryShown()).toBe(true);

    const group = {
      environmentId: TEST_ENVIRONMENT_ID,
      id: TEST_PROJECT_ID,
      displayName: "Family",
      memberProjectRefs: [],
    } as unknown as SidebarProjectSnapshot;
    openGroupArtifacts(group, null);
    expect(useArtifactsStore.getState().target).toMatchObject({
      artifactKey: null,
      openMode: "browse",
    });
    expect(libraryShown()).toBe(true);
    expect(libraryShown(true)).toBe(false);
  });

  it("focuses a named artifact and browses otherwise when the caller sets no mode", () => {
    const target = { ...home, artifactKey: null, presentedBy: null };
    expect(initialLibraryOpen(target, false)).toBe(true);
    expect(initialLibraryOpen({ ...target, artifactKey: "art_groceries_md" }, false)).toBe(false);
    expect(
      initialLibraryOpen({ ...target, artifactKey: "art_groceries_md", openMode: "browse" }, false),
    ).toBe(true);
  });
});
