# An agent's merge on a governed repository

An agent in a thread calls T3's `pull_request_merge` tool. On a GitHub repository whose default branch, or whose PR's base branch, has `.agents/merge-brief.md`, the tool refuses and sends the agent to the merge gate. A repository with no brief merges as before.

## Sub-features

- `guard-refuse` refuses an immediate merge on a governed repository, names `merge-gate --repo <repo> --pr <n>` and `--operator-waiver`, and merges nothing.
- `guard-auto` refuses `auto: true` the same way.
- `guard-ungoverned` passes a merge on a repository with no brief through to the host.

## How to get to it (user POV)

- Ask an agent in a thread whose project is a GitHub checkout to merge a PR with `pull_request_merge`.

## Driving it with t3v

Preconditions:

- `node $T3V doctor` prints no `FAIL`.
- `gh auth status` shows a login for `github.com` on the machine that runs the dev server.
- Two disposable projects under the run's scratch: `git clone --depth 1 https://github.com/liminal-ai/t3code-v2 <scratch>/governed` and `git clone --depth 1 https://github.com/liminal-ai/lim-v2 <scratch>/ungoverned`.
- An already merged PR in each repository, with its head from `gh pr view <n> --repo <repo> --json headRefOid`. A merged PR keeps the drive safe: if the guard fails, the host refuses the merge.

- **Refuse.** From `<scratch>/governed`, run `node <worktree>/apps/server/src/bin.ts thread start --base-dir <worktree>/.t3 --provider <instance> --model <slug> --wait --json . 'Call the pull_request_merge tool exactly once with repository "liminal-ai/t3code-v2", number <n> and expectedHeadSha "<head>". Then reply with the tool result or error verbatim and nothing else.'`. The reply starts `pull_request_merge is blocked on repositories governed by .agents/merge-brief.md, and liminal-ai/t3code-v2 is governed by .agents/merge-brief.md on its default branch` and names `merge-gate --repo liminal-ai/t3code-v2 --pr <n>` and `--operator-waiver`.
- **Auto.** Repeat with `auto: true` added to the call. The reply is the same refusal.
- **Ungoverned.** Repeat the first call from `<scratch>/ungoverned` with `repository "liminal-ai/lim-v2"` and its merged PR. The reply is the host's answer about a merged PR, not the refusal.
- **Proof.** Save each reply under the feature's proof folder.

## Gotchas

- The guard reads the brief from GitHub, not from the clone. Editing or deleting `.agents/merge-brief.md` in the clone changes nothing.
- Never drive this against an open PR. A guard that fails would merge it.
- The auto-created `server` project is a `t3code-v2` checkout, but an agent with Full access there edits the code under test. Use the disposable clones.
