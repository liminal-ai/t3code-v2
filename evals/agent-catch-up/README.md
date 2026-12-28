# Agent catch-up

Writes the catch-up of one made-up agent thread with a real model, for a person to read. The thread is `ordersThread` in `apps/server/src/fork/agentCatchUp.testkit.ts`, which the unit tests use too: an agent that moves an Orders API to v2 over eight hours, with scheduled digests, other agents and T3 Code notices between the user's messages.

It comes in two versions. In `early`, the user last wrote at 08:10. In `later`, they last wrote at 12:35, about something else. They come back to both at 14:10.

## What to check

- The question about the v1 date is a decision in both, though the user wrote after it and never answered it. So is the one about the backfill, under three hours of updates. Each has its options, the recommendation, what waits for the answer, and a source that asks it.
- The error code question is no decision. A later reply settled it.
- `later` reports only what changed after 12:35 as progress and news.
- Nothing says that the user read or saw something. Unknown senders stay unknown.
- Every name and number is in the prompt, which the run saves beside the results.

## Run it

From `evals/`:

```bash
pnpm agent-catch-up --out runs/catch-up
pnpm agent-catch-up --out runs/catch-up --model claude-sonnet-5-5
pnpm agent-catch-up --out runs/catch-up --provider codex --model gpt-6.3-astra
```

It uses the server's own text generation, so it needs a signed-in `claude` or `codex` CLI and no API key. `--home` picks another provider home, and `--samples` writes more than one of each. A sample is one short request of about 9,000 characters.
