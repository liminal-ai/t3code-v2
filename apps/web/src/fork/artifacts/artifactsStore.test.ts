import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  attachArtifact,
  attachedIds,
  attachedThreads,
  closeArtifacts,
  deleteArtifact,
  detachArtifact,
  openArtifacts,
  renameArtifact,
  resetSampleData,
  restoreVersion,
  setArtifactTaskChecked,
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
  });
  openArtifacts({ project: family, thread: patrick, projectThreads: [savannah, groceries] });
});

describe("opening", () => {
  it("seeds the project library and each thread's attachments from its title", () => {
    expect(library()).toHaveLength(30);
    expect(titles(patrick.key)).toEqual(["Drive itinerary", "Trip Companion", "Packing checklist"]);
    expect(titles(savannah.key)).toEqual(["Hotels", "Trip budget.csv"]);
    expect(titles(groceries.key)).toEqual([]);
    expect(state().target).toEqual({ project: family, thread: patrick, tab: "thread" });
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
