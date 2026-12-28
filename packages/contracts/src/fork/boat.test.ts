import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  BOAT_LAUNCH_FAILED,
  BOAT_NEVER_STARTED,
  type BoatPhase,
  boatHasBox,
  boatPhase,
  boatSettlesError,
  BoatStatus,
  boatStopsAt,
  BoatTemplateId,
  type BoatThreadView,
  NOT_A_BOAT_THREAD,
} from "./boat.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "../orchestrationV2.ts";

const decodeStatus = Schema.decodeUnknownSync(BoatStatus);
const PRINTED = {
  box: "bx_6gpd9j4y",
  state: "idle",
  createdAt: "2026-12-28T09:47:57.306Z",
  stopsAt: "2026-12-28T11:48:03.022Z",
  prepared: false,
  repo: "limbase",
  checkout: "lim-builder:/tmp/limboat-fresh",
  owner: "thread:1",
  lastSync: { at: "2026-12-28T09:48:09+00:00", commit: "70e153eeeab6ae03b090fd1a79df317f953677e5" },
  refused: null,
};
const NO_BOX = {
  ...PRINTED,
  box: null,
  state: null,
  createdAt: null,
  stopsAt: null,
  owner: null,
  lastSync: null,
};

const view = (status: unknown, extra: Partial<BoatThreadView> = {}): BoatThreadView => ({
  ...NOT_A_BOAT_THREAD,
  binding: { enabled: true, boxId: "bx_6gpd9j4y" },
  status: status === null ? null : decodeStatus(status),
  ...extra,
});

describe("lim-boat's status", () => {
  it.each<[BoatPhase, BoatThreadView]>([
    ["usable", view(PRINTED)],
    ["usable", view({ ...PRINTED, state: "ready", template: "limboard", setup: "done" })],
    ["setup-running", view({ ...PRINTED, template: "limboard", setup: "running" })],
    ["setup-failed", view({ ...PRINTED, template: "limboard", setup: "failed" })],
    ["stopping", view({ ...PRINTED, state: "stopping" })],
    ["stopped", view({ ...PRINTED, state: "stopped", setup: "failed" })],
    ["pending", view({ ...PRINTED, state: "creating" })],
    ["gone", view(NO_BOX)],
    ["never-started", view(NO_BOX, { binding: { enabled: true } })],
    ["starting", view(NO_BOX, { starting: true })],
    ["unknown", view(null, { statusError: "Boat did not answer" })],
  ])("reads as %s", (phase, shown) => {
    expect(boatPhase(shown)).toBe(phase);
  });

  it("gives a stop time only for a box that is up", () => {
    expect(boatStopsAt(view(PRINTED))).toBe(PRINTED.stopsAt);
    expect(boatStopsAt(view({ ...PRINTED, state: "stopped" }))).toBeNull();
    expect(boatStopsAt(view(null))).toBeNull();
  });

  it("counts a stopped or unchecked box as there, and only lim-boat's word as none", () => {
    expect(boatHasBox(view({ ...PRINTED, state: "stopped" }))).toBe(true);
    expect(boatHasBox(view(null))).toBe(true);
    expect(boatHasBox(view(NO_BOX, { starting: true }))).toBe(true);
    expect(boatHasBox(view(NO_BOX))).toBe(false);
    expect(boatHasBox(NOT_A_BOAT_THREAD)).toBe(false);
  });
});

describe("an error about a box that did not start", () => {
  const launchFailed = `${BOAT_LAUNCH_FAILED} lim-boat: no template node (exit 118)`;
  const unstarted = view(NO_BOX, { binding: { enabled: true } });
  const setupFailed = view({ ...PRINTED, setup: "failed" });

  it.each([
    ["a refused send, before there is a box", BOAT_NEVER_STARTED, unstarted, false],
    ["a refused send, once there is one", BOAT_NEVER_STARTED, setupFailed, true],
    ["a refused send, after the thread left Boat", BOAT_NEVER_STARTED, NOT_A_BOAT_THREAD, true],
    ["a failed launch, before there is a box", launchFailed, unstarted, false],
    ["a failed launch, while its setup is failed", launchFailed, setupFailed, false],
    ["a failed launch, once the box runs", launchFailed, view(PRINTED), true],
    ["a launch that never got to Boat", launchFailed, NOT_A_BOAT_THREAD, false],
    ["any other error", "The provider is signed out.", view(PRINTED), false],
  ])("%s", (_case, error, shown, settled) => {
    expect(boatSettlesError(error, shown)).toBe(settled);
  });
});

describe("a Boat launch", () => {
  const decodeStrategy = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchWorkspaceStrategy);

  it("is an optional part of a worktree launch", () => {
    const worktree = { type: "worktree", baseRef: "main" };
    expect(decodeStrategy(worktree)).toEqual(worktree);
    const boat = { ...worktree, boat: { enabled: true, templateId: "limboard" } };
    expect(decodeStrategy(boat)).toEqual(boat);
  });

  it("takes no template that lim-boat could read as an option", () => {
    const isTemplate = Schema.is(BoatTemplateId);
    expect(isTemplate("node-24.x")).toBe(true);
    for (const value of ["--discard", "", "a b", "../x"]) expect(isTemplate(value)).toBe(false);
  });
});
