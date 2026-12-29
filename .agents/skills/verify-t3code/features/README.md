# T3 Code verification map

This directory is the maintained source for verifying T3 Code's user-facing behavior on web and desktop. Read this index before you drive the app, then use the matching feature file as the recipe.

## Baseline preconditions

- Run every command from a shell where `T3V_RUN` names your run and `T3V=.agents/skills/verify-t3code/scripts/t3v.mjs`.
- Start this worktree's dev server with `node $T3V up`, never one against `~/.t3/userdata` or the prod data dir.
- Pair the helper's browser with `node $T3V browser open`.
- Require `node $T3V doctor` to print no `FAIL`.
- Add a disposable folder as the project for agent turns. The auto-created `server` project is this worktree's `apps/server`, and an agent with Full access there edits the code under test.
- Never drive an instance that this run did not start.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Prefer ARIA roles and accessible names over CSS selectors or DOM position.
- Treat every command as literal. Keep quoted names and flags unchanged.
- Keep agent prompts that tell the agent not to call tools or change files, unless the feature under test is a tool.
- Wait for a turn to end with `browser wait --gone "Working"`, never on a word your own message contains.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof is a screenshot after each action, and the ARIA snapshot of the final state.
- Mutation proof includes the outcome the feature file names, read with `node $T3V outcome`.
- Name artifacts in drive order under the feature's folder in proof.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with t3v` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Start a thread and run a turn](./agent-turn.md) covers the composer, the model picker, and how a run ends.
- [A delegated task's unanswered prompt](./delegated-requests.md) covers the parent's wake, the decline at 10 minutes with its note, the child finishing, and a top-level thread left alone.
- [A turn a provider's safety check refused](./provider-refusal-alert.md) covers the one notice in the receiving thread, a streak and a fresh refusal, the failures that send nothing, an archived receiver, a delegated child, and the off switch.
- [Projects](./projects.md) covers adding a local folder as a project and starting a thread in it.
- [Settings for verification](./settings.md) covers provider instances.
- [Pair another browser](./pairing.md) covers a fresh pairing URL, the pairing page, and a second browser.
- [Link another environment](./linked-environments.md) covers the Labs flag, linking two throwaway servers, the link list, a `delegate_task` on the linked one, and Forget.
- [A Claude thread on Limbase](./limbase-thread.md) covers a Limbase instance's turns, a compact inside the running process with background work across it, the retrieval tools, a restart, a Limbase outage, and the fork and Edit from here refusals.
- [Thread settings](./thread-settings.md) covers the Limbase compaction row at the foot of the details panel and its popover, the panel's density on a Limbase thread, Limbase compaction's fields, their guards and inheritance, the instance-level fields, and the 700k/100k seed.
- [Threads on a Boat VM](./boat.md) covers Boat in a new thread's workspace menu, its templates, the launch and its refusals, the Boat row's controls, and the archive and delete questions, all over the `lim-boat` stand-in.
- [Project Artifacts](./artifacts.md) covers the project library modal and its entry points, one library shared by a project's threads and kept from other projects, compound sites, editing with its conflict check, Git history and restore, `t3-artifact://` chips, `artifact_show`, and Save to Artifacts on HTML pages and attachments.
- [Inbox and Agents](./agents-group.md) covers the `Inbox | Agents` switch in the search row with its remembered view and quiet cue, Promote to agent and Move to Inbox, the flat cross-project roster with drag and Alt+Up/Alt+Down order and its status icons, Hide agent and the Hidden section that a request, failure or limit brings an agent back from, each view's own width, the project filter and New thread in Agents, links that keep the view, and the paths that must not pin, settle or snooze an agent.
- [An agent's merge on a governed repository](./agent-merge-guard.md) covers `pull_request_merge` refusing a merge, automatic or not, on a repository with a merge brief, and passing one on a repository without.
- [Import Claude Code and Codex history](./session-import.md) covers the welcome screen's project list and the import of the selected projects.
