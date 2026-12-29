import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { addQuoteToDraft, decisionText, formatCatchUpQuote } from "./agentCatchUpQuote";

const HERE = EnvironmentId.make("here");
const ELSEWHERE = EnvironmentId.make("elsewhere");
const LEAD = ThreadId.make("lead");
const lead = scopeThreadRef(HERE, LEAD);
const draftOf = (ref: typeof lead) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? null;

const quote = {
  catchUp: {
    model: "gpt-6-luna",
    generatedAt: "2026-03-17T11:40:00.000",
    throughAt: "2026-03-17T11:11:00.000",
  },
  part: "Waiting for you",
  text: "Which *queue* do we ship?\n\n  1. Redis",
};

beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
});

it("keeps the words as shown, says a model wrote them, and leaves the comment outside", () => {
  const lines = formatCatchUpQuote(quote, " We settled this. \n", "24-hour").split("\n");
  expect(lines[0]).toMatch(
    /^> \*\*Generated catch-up by gpt-6-luna\*\* · Waiting for you · written \w+ 17, 11:40, through 11:11$/u,
  );
  expect(lines.slice(1)).toEqual([
    "> ",
    "> Which *queue* do we ship?",
    "> ",
    ">   1. Redis",
    "",
    "We settled this.",
  ]);
});

it("says only what is recorded about a catch-up", () => {
  const catchUp = { model: null, generatedAt: null, throughAt: null };
  expect(formatCatchUpQuote({ ...quote, catchUp, text: "Idle." }, "", "locale")).toBe(
    "> **Generated catch-up** · Waiting for you\n> \n> Idle.\n\n",
  );
});

it("dates the cutoff when it was not the day the catch-up was written", () => {
  const catchUp = { ...quote.catchUp, throughAt: "2026-03-16T23:50:00.000" };
  expect(formatCatchUpQuote({ ...quote, catchUp }, "", "24-hour")).toMatch(
    / · written \w+ 17, 11:40, through \w+ 16, 23:50\n/u,
  );
});

it("quotes a decision in the order its card shows it, without the parts it lacks", () => {
  const decision = {
    subject: "Queue",
    question: "Redis or Postgres?",
    whyItMatters: "",
    options: ["Redis", "Postgres"],
    recommendation: "Postgres.",
    consequence: null,
    sourceMessageIds: [],
  };
  expect(decisionText(decision)).toBe(
    "Queue\nRedis or Postgres?\n- Redis\n- Postgres\nRecommendation: Postgres.",
  );
});

it.each([
  ["", "> Quote"],
  ["Half a thought", "Half a thought\n\n> Quote"],
  ["  Ends on a line\n", "  Ends on a line\n\n> Quote"],
  ["Ends below a quote\n\n", "Ends below a quote\n\n> Quote"],
])("adds to the draft %j without changing it", (before, after) => {
  useComposerDraftStore.getState().setPrompt(lead, before);
  expect(addQuoteToDraft(lead, "> Quote")).toBe(true);
  expect(draftOf(lead)).toBe(after);
});

it("writes to the thread it was given, on that thread's machine only", () => {
  const twin = scopeThreadRef(ELSEWHERE, LEAD);
  const other = scopeThreadRef(HERE, ThreadId.make("other"));
  useComposerDraftStore.getState().setPrompt(other, "Mine");
  addQuoteToDraft(twin, "> Quote");
  expect([draftOf(twin), draftOf(lead), draftOf(other)]).toEqual(["> Quote", null, "Mine"]);
});
