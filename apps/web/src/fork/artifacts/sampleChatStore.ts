/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { create } from "zustand";

import { resolveArtifactByRef } from "./artifactLinks";
import {
  presentArtifactIfActive,
  projectLibrary,
  saveFromAgent,
  useArtifactsStore,
  type ThreadPlace,
} from "./artifactsStore";

export const SAMPLE_AGENT = "Patrick";
export const REPLY_DELAY_MS = 450;
export const AWAY_DELAY_MS = 3_000;

interface SampleTurn {
  readonly id: string;
  readonly author: "you" | "agent";
  readonly text: string;
}

interface SampleChatState {
  /** Simulated turns per thread; a thread without an entry shows the seeded history. */
  readonly turns: Readonly<Record<string, readonly SampleTurn[]>>;
  readonly pending: Readonly<Record<string, PendingReply>>;
}

interface PendingReply {
  /** Epoch ms. */
  readonly landsAt: number;
  readonly delayMs: number;
}

/** Stage 0 plays Patrick's side of the chat in memory; nothing reaches a provider. */
export const useSampleChatStore = create<SampleChatState>(() => ({ turns: {}, pending: {} }));

const SEEDED_TURNS: readonly SampleTurn[] = [
  {
    id: "seeded",
    author: "agent",
    text: "Two weeks ago we saved the [Drive itinerary](t3-artifact://drive-itinerary) and built the [Trip Companion](t3-artifact://trip-companion) for the road. Both live in the Family library.",
  },
];

export function sampleTurns(
  state: Pick<SampleChatState, "turns">,
  threadKey: string,
): readonly SampleTurn[] {
  return state.turns[threadKey] ?? SEEDED_TURNS;
}

interface SampleRequest {
  /** Present opens the artifact for the user; save only updates and attaches it. */
  readonly kind: "present" | "save";
  readonly ref: string;
}

const PRESENT_WORDS = /\b(?:show|open|pull up|bring up|see)\b/;
const SAVE_WORDS = /\b(?:save|update|attach|add)\b/;
const ARTIFACT_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/companion/, "trip-companion"],
  [/packing/, "packing-checklist"],
  [/\bmap\b/, "savannah-route-map"],
  [/itinerary|\bdrive\b/, "drive-itinerary"],
  [/hotel/, "hotels"],
  [/budget/, "trip-budget"],
  [/kitchen/, "kitchen-layout-planner"],
];

export function matchSampleRequest(prompt: string): SampleRequest | null {
  const text = prompt.toLowerCase();
  const kind = PRESENT_WORDS.test(text) ? "present" : SAVE_WORDS.test(text) ? "save" : null;
  const ref = ARTIFACT_WORDS.find(([words]) => words.test(text))?.[1];
  return kind && ref ? { kind, ref } : null;
}

const timers = new Set<ReturnType<typeof setTimeout>>();
let turnCount = 0;

function appendTurn(threadKey: string, author: SampleTurn["author"], text: string): void {
  turnCount += 1;
  const turn: SampleTurn = { id: `turn-${turnCount}`, author, text };
  useSampleChatStore.setState((state) => ({
    turns: { ...state.turns, [threadKey]: [...sampleTurns(state, threadKey), turn] },
  }));
}

function reply(place: ThreadPlace, request: SampleRequest): void {
  const library = projectLibrary(useArtifactsStore.getState(), place.project);
  const artifact = resolveArtifactByRef(library, request.ref);
  if (!artifact) {
    appendTurn(place.thread.key, "agent", `I can't find that in ${place.project.name} anymore.`);
    return;
  }
  const link = `[${artifact.title}](t3-artifact://${request.ref})`;
  if (request.kind === "save") {
    saveFromAgent(place, artifact.id, SAMPLE_AGENT, "Updated from chat (sample)");
    appendTurn(place.thread.key, "agent", `I updated ${link} and attached it to this thread.`);
    return;
  }
  appendTurn(place.thread.key, "agent", `Here's the ${link}.`);
  presentArtifactIfActive({ ...place, artifactId: artifact.id, presentedBy: SAMPLE_AGENT });
}

/** Plays a prompt the sample understands and returns true; any other prompt is left alone. */
export function sendSamplePrompt(
  place: ThreadPlace,
  prompt: string,
  delayMs = REPLY_DELAY_MS,
): boolean {
  const request = matchSampleRequest(prompt);
  if (!request) return false;
  const threadKey = place.thread.key;
  appendTurn(threadKey, "you", prompt.trim());
  useSampleChatStore.setState((state) => ({
    pending: { ...state.pending, [threadKey]: { landsAt: Date.now() + delayMs, delayMs } },
  }));
  const timer = setTimeout(() => {
    timers.delete(timer);
    useSampleChatStore.setState((state) => {
      const { [threadKey]: _landed, ...pending } = state.pending;
      return { pending };
    });
    reply(place, request);
  }, delayMs);
  timers.add(timer);
  return true;
}

export function resetSampleChat(): void {
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  useSampleChatStore.setState({ turns: {}, pending: {} });
}
