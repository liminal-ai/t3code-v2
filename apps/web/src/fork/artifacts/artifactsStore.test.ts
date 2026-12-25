import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  attachArtifact,
  attachedIds,
  attachedThreads,
  closeArtifacts,
  deleteArtifact,
  detachArtifact,
  openArtifacts,
  presentArtifactIfActive,
  renameArtifact,
  resetSampleData,
  restoreVersion,
  saveFromAgent,
  setArtifactTaskChecked,
  setForegroundThread,
  useArtifactsStore,
} from "./artifactsStore";
import { currentContent } from "./model";

const family = { key: "env:family", name: "Family" };
const workshop = { key: "env:workshop", name: "Workshop" };
const patrick = { key: "env:t-patrick", title: "Patrick" };
const savannah = { key: "env:t-savannah", title: "Savannah hotels" };
const groceries = { key: "env:t-groceries", title: "Grocery run" };

const state = () => useArtifactsStore.getState();
const library = (key = family.key) => state().libraries[key] ?? [];
const titles = (threadKey: string) =>
  (state().attachments[threadKey] ?? []).map(
    (id) => library().find((artifact) => artifact.id === id)?.title,
  );

beforeEach(() => {
  useArtifactsStore.setState({
    libraries: {},
    attachments: {},
    threads: {},
    selection: {},
    open: false,
    target: null,
    foregroundThreadKey: null,
  });
  openArtifacts({ project: family, thread: patrick, projectThreads: [savannah, groceries] });
});

describe("opening", () => {
  it("seeds the project library and each thread's attachments from its title", () => {
    expect(library()).toHaveLength(30);
    expect(titles(patrick.key)).toEqual(["Drive itinerary", "Trip Companion", "Packing checklist"]);
    expect(titles(savannah.key)).toEqual(["Hotels", "Trip budget.csv"]);
    expect(titles(groceries.key)).toEqual([]);
    expect(state().target).toEqual({
      project: family,
      thread: patrick,
      tab: "thread",
      artifactId: null,
      presentedBy: null,
    });
  });

  it("opens on the project when the thread has nothing attached", () => {
    openArtifacts({ project: family, thread: groceries, projectThreads: [] });
    expect(state().target?.tab).toBe("project");
  });

  it("gives each project its own library", () => {
    openArtifacts({ project: workshop, thread: null, projectThreads: [] });
    expect(library(workshop.key).map((artifact) => artifact.title)).toEqual([
      "Workbench joinery plan",
      "Cut list optimizer",
      "Lumber price sheet.csv",
      "Shop layout.svg",
      "Dust collector manual.pdf",
      "Router jig template.dxf",
    ]);
    expect(library()).toHaveLength(30);
  });

  it("falls back to a starter library for any other project", () => {
    openArtifacts({
      project: { key: "env:other", name: "Taxes 2027" },
      thread: null,
      projectThreads: [],
    });
    expect(library("env:other")).toHaveLength(4);
  });

  it("shows which threads share an artifact, sample peers included", () => {
    const hotels = library().find((artifact) => artifact.title === "Hotels")!;
    expect(attachedThreads(state(), family.key, hotels.id).map((thread) => thread.title)).toEqual([
      "Savannah hotels",
      "Savannah hotel options",
    ]);
  });
});

describe("opening on one artifact", () => {
  it("opens on the thread tab when the artifact is attached there, and remembers it", () => {
    openArtifacts({
      project: family,
      thread: patrick,
      projectThreads: [],
      artifactId: "packing-checklist",
      presentedBy: "Patrick",
    });
    expect(state().target).toMatchObject({
      tab: "thread",
      artifactId: "packing-checklist",
      presentedBy: "Patrick",
    });
    expect(state().selection[family.key]).toBe("packing-checklist");
  });

  it("opens on the project tab for an artifact the thread has not attached", () => {
    openArtifacts({ project: family, thread: patrick, projectThreads: [], artifactId: "hotels" });
    expect(state().target).toMatchObject({
      tab: "project",
      artifactId: "hotels",
      presentedBy: null,
    });
  });

  it("ignores an artifact the project does not have", () => {
    const before = state().selection;
    openArtifacts({
      project: family,
      thread: patrick,
      projectThreads: [],
      artifactId: "deleted-long-ago",
      presentedBy: "Patrick",
    });
    expect(state().target).toMatchObject({ tab: "thread", artifactId: null, presentedBy: null });
    expect(state().selection).toBe(before);
  });
});

describe("an agent presenting an artifact", () => {
  const present = () =>
    presentArtifactIfActive({
      project: family,
      thread: patrick,
      projectThreads: [savannah],
      artifactId: "packing-checklist",
      presentedBy: "Patrick",
    });

  it("opens it while the user is looking at the agent's thread", () => {
    closeArtifacts();
    setForegroundThread(patrick.key);
    expect(present()).toBe(true);
    expect(state().open).toBe(true);
    expect(state().target).toMatchObject({
      thread: patrick,
      artifactId: "packing-checklist",
      presentedBy: "Patrick",
    });
  });

  it("does nothing while the user is elsewhere, and nothing when they come back", () => {
    closeArtifacts();
    const session = state().session;
    setForegroundThread(savannah.key);
    expect(present()).toBe(false);
    setForegroundThread(patrick.key);
    expect(state()).toMatchObject({ open: false, session });
    setForegroundThread(null);
    expect(present()).toBe(false);
    expect(state().open).toBe(false);
  });

  it("leaves a library the user already has open alone", () => {
    setForegroundThread(patrick.key);
    const session = state().session;
    expect(present()).toBe(false);
    expect(state().session).toBe(session);
  });
});

describe("an agent saving from chat", () => {
  it("adds a version under the agent's name and attaches it to the thread", () => {
    const fresh = { key: "env:t-florida", title: "Florida plans" };
    saveFromAgent(
      { project: family, thread: fresh, projectThreads: [] },
      "trip-budget-csv",
      "Patrick",
      "Updated from chat",
    );
    expect(titles(fresh.key)).toEqual([
      "Drive itinerary",
      "Trip Companion",
      "Packing checklist",
      "Trip budget.csv",
    ]);
    const budget = library().find((artifact) => artifact.id === "trip-budget-csv")!;
    expect(budget.versions).toHaveLength(3);
    expect(budget.versions[0]).toMatchObject({ author: "Patrick", summary: "Updated from chat" });
    expect(budget.versions[0].content).toBe(budget.versions[1]!.content);
  });
});

describe("attach, detach and delete", () => {
  const itinerary = () => library().find((artifact) => artifact.title === "Drive itinerary")!;

  it("detaches from one thread and keeps the artifact in the project", () => {
    const index = detachArtifact(patrick.key, itinerary().id);
    expect(index).toBe(0);
    expect(titles(patrick.key)).toEqual(["Trip Companion", "Packing checklist"]);
    expect(library()).toHaveLength(30);

    attachArtifact(patrick.key, itinerary().id, index);
    expect(titles(patrick.key)[0]).toBe("Drive itinerary");
  });

  it("attaches once, at the end", () => {
    const hotels = library().find((artifact) => artifact.title === "Hotels")!;
    attachArtifact(patrick.key, hotels.id);
    attachArtifact(patrick.key, hotels.id);
    expect(titles(patrick.key)).toEqual([
      "Drive itinerary",
      "Trip Companion",
      "Packing checklist",
      "Hotels",
    ]);
  });

  it("deletes from the project and from every thread", () => {
    const hotels = library().find((artifact) => artifact.title === "Hotels")!;
    attachArtifact(patrick.key, hotels.id);
    deleteArtifact(family.key, hotels.id);
    expect(library()).toHaveLength(29);
    expect(titles(patrick.key)).not.toContain("Hotels");
    expect(titles(savannah.key)).toEqual(["Trip budget.csv"]);
  });

  it("counts a thread not seen yet without the artifacts deleted since", () => {
    const hotels = library().find((artifact) => artifact.title === "Hotels")!;
    deleteArtifact(family.key, hotels.id);
    expect(attachedIds(state(), family, { key: "env:new", title: "Hotel ideas" })).toHaveLength(1);
  });
});

describe("editing", () => {
  it("keeps thread attachments through a rename and move", () => {
    const id = library()[0]!.id;
    renameArtifact(family.key, id, { title: "Road trip plan", folder: ["Travel"] });
    expect(titles(patrick.key)[0]).toBe("Road trip plan");
    expect(library()[0]).toMatchObject({ title: "Road trip plan", folder: ["Travel"] });
  });

  it("checks a task in the markdown itself", () => {
    const checklist = library().find((artifact) => artifact.title === "Packing checklist")!;
    const content = currentContent(checklist);
    if (content.kind !== "markdown") throw new Error("expected markdown");
    const offset = content.body.indexOf("[ ] Sunglasses");
    setArtifactTaskChecked(family.key, checklist.id, offset, true);
    const after = currentContent(library().find((artifact) => artifact.id === checklist.id)!);
    expect(after.kind === "markdown" && after.body).toContain("- [x] Sunglasses");
  });

  it("restores an old version as a new version on top", () => {
    const itinerary = library()[0]!;
    const first = itinerary.versions.at(-1)!;
    restoreVersion(family.key, itinerary.id, first.id);
    const restored = library()[0]!;
    expect(restored.versions).toHaveLength(4);
    expect(restored.versions[0]).toMatchObject({
      summary: "Restored version 1",
      content: first.content,
    });
  });
});

describe("reset", () => {
  it("puts the sample back and keeps the library open on the same threads", () => {
    deleteArtifact(family.key, library()[0]!.id);
    detachArtifact(savannah.key, library()[0]!.id);
    resetSampleData();
    expect(library()).toHaveLength(30);
    expect(titles(savannah.key)).toEqual(["Hotels", "Trip budget.csv"]);
    expect(titles(patrick.key)).toHaveLength(3);
    expect(state().open).toBe(true);
    closeArtifacts();
    expect(state().open).toBe(false);
  });
});
