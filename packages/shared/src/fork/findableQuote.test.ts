import { expect, it } from "vite-plus/test";

import { findableQuote } from "./findableQuote.ts";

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
  ["a list of short items", "1. Done\n2. Shipped it", "Shipped it"],
  ["the one line that does not repeat", "OK\n\nOK\n\nShipped it", "Shipped it"],
  ["a line under a repeated heading", "## Done\n\n**Done**, 12 passed", "12 passed"],
  ["a link's words, not its target", "[Read it](https://example.com/Read)", "Read it"],
])("quotes from %s", (_name, markdown, quote) => {
  expect(findableQuote(markdown)).toBe(quote);
});

it.each([
  ["code alone", "```\nmake deploy now please\n```"],
  ["no words", "👍"],
  ["a paragraph it repeats", "**Done.**\n\n**Done.**"],
  ["short lines it repeats", "Done\n- Done\n1. Done"],
  ["a sentence it repeats with other marks", "The fix is in\n\nThe **fix** is in"],
  ["a sentence it repeats across a line break", "The fix is in\n\nThe fix\nis in"],
  ["words that its code repeats", "Done\n\n```\nDone\n```"],
  ["a bare URL", "https://github.com/pingdotgg/t3code/pull/1"],
])("has nothing to quote from %s", (_name, markdown) => {
  expect(findableQuote(markdown)).toBeNull();
});
