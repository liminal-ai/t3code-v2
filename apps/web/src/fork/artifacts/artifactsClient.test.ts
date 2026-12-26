import { toArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { createFakeArtifactsClient } from "./artifacts.testkit";

const PROJECT = ProjectId.make("project-client");

describe("the client contract", () => {
  it("refuses a save against a revision that moved, with the current one", async () => {
    const fake = createFakeArtifactsClient(
      [{ path: "notes/plan.md", content: "- [ ] a" }],
      PROJECT,
    );
    const read = await fake.client.get({ projectId: PROJECT, key: "art_notes_plan_md" });
    fake.editElsewhere("art_notes_plan_md", "- [x] a");
    const refusal = await fake.client
      .update({
        projectId: PROJECT,
        key: "art_notes_plan_md",
        content: "- [ ] a\n- [ ] b",
        expectedRevision: read.revision,
        actor: { kind: "user", label: "User" },
      })
      .catch(toArtifactRequestError);
    expect(refusal).toMatchObject({
      code: "revision_conflict",
      currentRevision: fake.summary("art_notes_plan_md").revision,
    });
  });
});
