import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { attachedIds, setForegroundThread, useArtifactsStore } from "./artifactsStore";
import {
  AWAY_DELAY_MS,
  matchSampleRequest,
  REPLY_DELAY_MS,
  resetSampleChat,
  sampleTurns,
  sendSamplePrompt,
  useSampleChatStore,
} from "./sampleChatStore";

const family = { key: "env:family", name: "Family" };
const patrick = { key: "env:t-patrick", title: "Patrick" };
const groceries = { key: "env:t-groceries", title: "Grocery run" };
const place = { project: family, thread: patrick, projectThreads: [groceries] };

const turns = () => sampleTurns(useSampleChatStore.getState(), patrick.key);
const lastReply = () => turns().at(-1)?.text;
const artifacts = () => useArtifactsStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  resetSampleChat();
  useArtifactsStore.setState({
    libraries: {},
    attachments: {},
    threads: {},
    selection: {},
    open: false,
    target: null,
    foregroundThreadKey: null,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("matchSampleRequest", () => {
  it("tells presenting from saving and finds the artifact by a keyword", () => {
    expect(matchSampleRequest("Patrick, show me the Florida packing list")).toEqual({
      kind: "present",
      ref: "packing-checklist",
    });
    expect(matchSampleRequest("open the trip companion")).toEqual({
      kind: "present",
      ref: "trip-companion",
    });
    expect(matchSampleRequest("Save the budget")).toEqual({ kind: "save", ref: "trip-budget" });
    expect(matchSampleRequest("attach hotels")).toEqual({ kind: "save", ref: "hotels" });
  });

  it("leaves other prompts to the real agent", () => {
    expect(matchSampleRequest("What's the weather in Savannah?")).toBeNull();
    expect(matchSampleRequest("show me something nice")).toBeNull();
    expect(matchSampleRequest("packing list")).toBeNull();
  });
});

describe("sendSamplePrompt", () => {
  it("starts from a seeded history whose links never open anything", () => {
    expect(
      turns()
        .map((turn) => turn.text)
        .join(" "),
    ).toContain("[Drive itinerary](t3-artifact://drive-itinerary)");
    setForegroundThread(patrick.key);
    vi.runAllTimers();
    expect(artifacts().open).toBe(false);
  });

  it("replies with a durable link and presents it on the thread the user is looking at", () => {
    setForegroundThread(patrick.key);
    expect(sendSamplePrompt(place, "Patrick, show me the Florida packing list")).toBe(true);
    expect(turns().at(-1)).toMatchObject({ author: "you" });
    expect(useSampleChatStore.getState().pending[patrick.key]?.delayMs).toBe(REPLY_DELAY_MS);
    expect(artifacts().open).toBe(false);

    vi.advanceTimersByTime(REPLY_DELAY_MS);
    expect(lastReply()).toBe("Here's the [Packing checklist](t3-artifact://packing-checklist).");
    expect(useSampleChatStore.getState().pending[patrick.key]).toBeUndefined();
    expect(artifacts().target).toMatchObject({
      artifactId: "packing-checklist",
      presentedBy: "Patrick",
      thread: patrick,
    });
    expect(artifacts().open).toBe(true);
  });

  it("does not open or queue a presentation after the user switched threads", () => {
    setForegroundThread(patrick.key);
    sendSamplePrompt(place, "Patrick, show me the Trip Companion", AWAY_DELAY_MS);
    setForegroundThread(groceries.key);
    vi.advanceTimersByTime(AWAY_DELAY_MS);
    expect(lastReply()).toBe("Here's the [Trip Companion](t3-artifact://trip-companion).");
    expect(artifacts().open).toBe(false);

    setForegroundThread(patrick.key);
    vi.runAllTimers();
    expect(artifacts().open).toBe(false);
  });

  it("saves and attaches without opening the library", () => {
    setForegroundThread(patrick.key);
    sendSamplePrompt(place, "Patrick, update the trip budget with the gas estimate");
    vi.advanceTimersByTime(REPLY_DELAY_MS);
    expect(lastReply()).toBe(
      "I updated [Trip budget.csv](t3-artifact://trip-budget) and attached it to this thread.",
    );
    expect(attachedIds(artifacts(), family, patrick)).toContain("trip-budget-csv");
    expect(artifacts().open).toBe(false);
  });

  it("says so when the artifact is gone", () => {
    setForegroundThread(patrick.key);
    useArtifactsStore.setState({ libraries: { [family.key]: [] } });
    sendSamplePrompt(place, "show me the hotels");
    vi.advanceTimersByTime(REPLY_DELAY_MS);
    expect(lastReply()).toBe("I can't find that in Family anymore.");
    expect(artifacts().open).toBe(false);
  });

  it("ignores prompts it does not understand", () => {
    expect(sendSamplePrompt(place, "How long is the drive?")).toBe(false);
    expect(turns()).toHaveLength(1);
  });

  it("clears its turns and cancels a pending reply on reset", () => {
    setForegroundThread(patrick.key);
    sendSamplePrompt(place, "show me the packing list");
    resetSampleChat();
    vi.runAllTimers();
    expect(turns()).toHaveLength(1);
    expect(useSampleChatStore.getState().pending).toEqual({});
    expect(artifacts().open).toBe(false);
  });
});
