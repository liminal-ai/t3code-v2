import { expect, it } from "vite-plus/test";

import { findableQuote } from "./findableQuote";

it.each([
  [
    "plain prose",
    "I paused the rollout and moved the canary back to 0%.",
    "I paused the rollout and moved the canary back to",
  ],
  ["a numbered list", "1. Merged the pull request\n2. Started it", "Merged the pull request"],
  ["a heading and emphasis", "## Done\n\n**All** the tests pass now.", "the tests pass now"],
  ["a path and a URL", "apps/web/x.ts\nhttps://example.com/a is ready to read", "is ready to read"],
  ["code first", "```ts\nconst one two three\n```\nThe fix is in.", "The fix is in"],
  [
    "words it repeats",
    "Run the tests\n\nRun the tests\n\nThen merge the branch",
    "Then merge the branch",
  ],
  ["a short reply", "**Done.**", "Done."],
  ["text without spaces", "部署已经完成。", "部署已经完成。"],
])("quotes from %s", (_name, markdown, quote) => {
  expect(findableQuote(markdown)).toBe(quote);
});

it("has nothing to quote from code or marks alone", () => {
  expect(findableQuote("```\nmake deploy now please\n```")).toBeNull();
  expect(findableQuote("👍")).toBeNull();
});
