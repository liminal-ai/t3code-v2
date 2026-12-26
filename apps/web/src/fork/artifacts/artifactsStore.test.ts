import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactPresentEvent } from "@t3tools/contracts/fork/artifacts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { TEST_ENVIRONMENT_ID, TEST_PROJECT_ID } from "./artifacts.testkit";
import {
  closeArtifacts,
  openArtifacts,
  presentArtifact,
  resetArtifactsStore,
  setForegroundThread,
  useArtifactsStore,
} from "./artifactsStore";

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
