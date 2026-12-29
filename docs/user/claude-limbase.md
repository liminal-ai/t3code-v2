# Claude threads on Limbase

A Claude instance can run its threads on Limbase, the memory service on this machine. Limbase keeps
every message of a thread. When the thread's context reaches 700,000 tokens, Limbase compacts it to
a view of about 100,000 tokens. A compact usually happens inside the running Claude Code process, so
the session, its background commands and its subagents go on. **Known costs** lists the cases that
start a new process instead. Claude Code's own summary never runs on
these threads. A thread can therefore run for millions of tokens. The agent gets two tools,
`get_turns` and `get_messages`, to read back any part of the thread that the view folded.

## Set up a Limbase instance

1. Run a Limbase service on this machine. Its home folder holds `config/membase.json`, which names
   the service's socket. The Limbase repository's `docs/runbooks/local-install.md` shows how to install
   and start it.
   The commit in `vendor/limbase/pin.json` is the service version that T3 Code's bundled Limbase
   host expects. Upgrade in this order:

   1. Deploy the Convex functions and the schema of that commit. The functions add an optional
      `anyClose` argument to the `ledger:liveChain` query (`convex/ledger.ts`), so a deployment of the
      schema alone does not install it. The schema only adds the optional field
      `openStepExcessTokens` to `installReceipts` (`convex/schema.ts`).
   2. Upgrade the Limbase service to that commit.
   3. Upgrade T3 Code.

   To roll back, roll back T3 Code and the service, and keep the new Convex functions and schema.
   Never roll them back after a receipt holds `openStepExcessTokens`.

   A host and a service on different contract versions fail every step on a Limbase thread, and the
   error names both. The same contract version does not prove that the two match. Limbase
   `636eeb90` and `f4c88dad` both speak version 2, but only `f4c88dad` keeps an answer's unread tool
   results whole through a compaction. An older service drops the `answerId` that this host sends.
   On that service, or with an older T3 Code on the new service, a compaction can still lose an
   earlier tool result of an answer whose results came between its calls. Turns captured before the
   upgrade have no `answerId` and keep that risk, because nothing repairs or backfills them. An
   older service can also miss the attachment details that the host sends, or refuse the rebuild
   that `/compact` asks for. That `/compact` then fails with `this Limbase service is too old to
   rebuild the view for /compact`.

2. Install the Claude Code version that the bundled Limbase host is tested on, in a folder of its
   own, so that it never updates itself:

   ```bash
   npm install --prefix ~/.local/share/limbase-claude/2.1.322 \
     @anthropic-ai/claude-agent-sdk-linux-x64@0.3.322
   ~/.local/share/limbase-claude/2.1.322/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --version
   ```

   The second command prints `2.1.322 (Claude Code)`. On another platform, use that platform's
   package, such as `@anthropic-ai/claude-agent-sdk-darwin-arm64`.

3. Open **Settings > Providers** and add a **Claude** instance, or edit one.
4. Set **Binary path** to the `claude` binary from step 2.
5. Set **Limbase home** to the Limbase home folder, for example `~/.limbase/home`.
6. Leave **Compact idle threads** at **Never**, or at **Use default** while the default is off.
7. **Auto-compact after** has no effect on a Limbase instance. The Limbase host sets Claude Code's
   compact window itself, and Limbase decides when to compact.

Threads that start on the instance after this run on Limbase. A thread that started on the instance
before you set **Limbase home** stays a plain Claude thread. A thread on any other instance is not
changed.

### Why the CLI version matters

Limbase writes Claude Code's session file when it starts a session again from Limbase, in the format
of the Claude Code version its host is tested on. The host also gives that Claude Code a plugin of
its own, which runs each compact, and the plugin uses parts of Claude Code that may change in
another version. The `claude` on your PATH updates itself, so do not use it for a Limbase instance.
When a Limbase thread starts on another version, the server log shows the warning
`limbase.claude-code-version` with both versions, and the thread still runs.

The tested version is in `vendor/limbase/` of this repository: `limbase.claudeCode` in the
`package.json` inside the tarball. When the fork updates the tarball, repeat step 2 with the new
version, and change **Binary path** to it.

## Change when a thread compacts

A Limbase thread compacts when its context passes **Compact at**, and the compact leaves a view of
**Down to**. Each takes tokens, such as `700k`, or a share of the model's context window, such as
`70%`.

- **Every thread of an instance.** In **Settings > Providers**, select the instance and set
  **Limbase: compact at** and **Limbase: down to**, below **Limbase home**. Each thread gets the
  change at its next turn.
- **One thread.** At the foot of the thread details panel, under **Context** when that row is on,
  the **Limbase compaction** row shows the policy Limbase holds for the thread, such as
  `700k → 100k`. A value the thread sets itself is in the normal text colour, and a value it
  inherits is grey. Click the row to change the values. A blank field uses the instance's value, or
  Limbase's default for the model when the instance sets none. A saved value reaches the thread's
  Limbase thread at once. A thread that has not run a turn yet has no Limbase thread: T3 keeps the
  value and gives it to the Limbase thread when the first turn creates it.
- **Apply a new Down to at once.** After you change **Down to**, send `/compact` in the thread.
  Limbase builds the view again at the new target from the whole thread. The thread does not have
  to reach **Compact at** first, and the agent does not answer the command. A larger **Down to**
  can bring back earlier messages and attachments. If the view grows, Claude gets a rebuild notice.
- **A refused value.** When a guard or Limbase refuses a value, the field keeps it with the reason
  under it, and the row's values turn red. Closing the popover keeps both, so the row stays red
  until you clear the field or save a value that is accepted. Moving to another thread drops it.

When neither the thread nor the instance sets a value, Limbase's default for the model applies:
400k → 120k on a 200k model, 85k → 42k on Haiku, and 700k → 120k on a 1M model. A 400k trigger is
past a 200k window, so Limbase compacts at its hard limit, the window less 8% (184k on a 200k
window), and the row shows that warning. A value saved on the thread or the instance replaces the
default.

**Down to** is at least 24k and below **Compact at**, and a **Compact at** set on a thread must fit
the model's window. A **Down to** of 300k or more turns Limbase's cold return off. Until Claude
reports the window of a model the catalog does not know, a saved value is kept but sends Limbase
nothing.

T3 owns each Limbase thread's policy. A policy set by hand with `limbase thread policy` lasts until
T3 applies its own again: at the next query open, or at the next turn whose resolved policy
changes, such as after a model switch or a setting that resolves to different tokens. A turn whose
policy has not changed makes no Limbase call, so T3 does not undo a hand edit at every turn. To
change a thread's bounds for good, change them in the details panel or on the instance.

## What you see

- **A compact.** The thread shows a **Context compacted** row, and the turn goes on in the same
  Claude Code process, except in the cases that **Known costs** lists. Background commands and
  subagents keep running. The agent is told once, with
  the context's size before and after and the background tasks still running.
- **`/compact`.** Limbase builds the view again at the thread's current **Down to**, from the whole
  thread. Claude Code's own summary does not run. The thread shows **Context compacted**. If the current
  view already fits the plan, the command succeeds without creating another view revision.
- **A `/compact` that Limbase cannot rebuild.** When Limbase cannot read what it plans from, such as
  the thread's summaries or the skills it loaded, or the new view would not install, the session
  keeps the view it has. The thread shows **Context compaction failed** with `skipped: limbase:
  kept the view this session holds:`, the reason, and `/compact again to retry.`
- **A view without summaries or skills.** An automatic compact still installs when Limbase could
  not read the summaries of the compacted turns or the skills loaded in them. The agent is told the
  view is degraded, and may tell you. Run the `limbase thread status` command that the agent quotes,
  and follow its advice before you send `/compact` again.
- **Each step.** Limbase saves each step before the next request. Each step waits about 0.2 seconds
  for that.
- **A step that Limbase fails.** The run fails, and the thread shows a provider error that starts
  `limbase: stopped at`, then where and why. A step stopped at a prompt also shows a warning line
  that starts `Operation stopped by hook:`. A queued message waits, as after any failed run. Send
  the next message when Limbase is back, and the thread goes on.
- **Limbase down.** A step waits up to 90 seconds for Limbase, then fails as above. A new thread
  fails at once with `Limbase: the service did not create a thread`, or `Limbase: could not reach the
  Limbase home` when the home folder has no `config/membase.json`. The server and other threads keep
  running.
- **Fork.** A Limbase thread does not fork natively yet. A fork shows `Could not fork the source
  conversation natively (Limbase does not fork threads yet). Started a fresh session with its
  history.` The fork is then a new Limbase thread that starts from a summary of the source.
- **Edit from here.** Works as on any Claude thread. When you send the edited message, Limbase cuts
  the thread back to the turn before it, and the answer knows nothing after that turn. Editing the
  first message starts a new Limbase thread, and the old one stays in Limbase as it was.
  `t3 thread show <thread>` prints the provider thread and the current Limbase thread, and
  `limbase thread show <th id>` prints that thread's alias once its first message is sent. The alias
  `claude:<provider thread id>` keeps naming the Limbase thread that the T3 thread began on.
- **A thread that fails with `AliasBoundToOtherThread`.** An earlier T3 Code release could not go on
  after an edit of the first message: every message fails with `limbase: stopped at capture: the
  thread did not open: AliasBoundToOtherThread`. This release does not mend such a thread by itself.
  Look at the timeline since that edit:
  - It shows no answer, no tool activity and no file change, and you need nothing from it: edit the
    first message again. The thread starts over.
  - It shows anything else, or you are not sure: move the thread to a new Limbase thread, as
    described under **Go on after a rollback**. A message with no answer can still have done work,
    such as a file it wrote before it failed. Editing the first message again takes that work out of
    what the agent knows, even when you choose **Revert and keep changes**, which keeps only the
    files.
- **An edit that Limbase cannot make.** The run fails with `limbase: stopped at`, the reason, and
  a sentence that says what to do. Every message you send fails the same way until you edit again.
  `rollback refused: anchor` and `overBound` (more than 1,001 turns after the edited message) say
  `Edit an earlier message to go on.` Any other failure of the edited message, such as a Limbase
  that is down, says `Edit the message again to retry.`
- **Resume.** After you stop a turn, or a turn stops on a usage limit, **Resume** sends the
  message `Continue where you left off.` to the agent. On a plain Claude thread, **Resume** continues
  the stopped turn natively instead.
- **Restarts.** After a restart of T3 Code, or after the 30-minute idle release, the thread goes on
  from the view that Limbase last installed, under the same Claude session.

## Go on after a rollback

Rolling T3 Code back to a release that fails with `AliasBoundToOtherThread` stops each thread whose
first message was edited and that is then sent a message. It still fails after you upgrade again. To
keep its turns, give it a new Limbase thread. `MEMBASE_HOME` is the **Limbase home** of the thread's
instance.

1. Run `t3 thread show <thread>`. Note the instance, which is the part before `/` on the second line,
   and the Limbase thread, which is where the older history stays.
2. Run `MEMBASE_HOME=<Limbase home> limbase thread create`. It prints the id of an empty Limbase thread.
3. Run `t3 thread export-manifest <thread>`. Note `lastRunOrdinal` and `historyDigest`.
4. Bind the thread. When more than one Claude instance has a Limbase home, add
   `--provider <instance>` with the instance from step 1.

   ```bash
   t3 thread limbase-bind <thread> --limbase-thread-id <new th id> --session-id <new UUID> \
     --if-last-run <lastRunOrdinal> --if-history <historyDigest>
   ```

5. Send a message. T3 Code gives the agent the thread's own history as text, once.

Within the size limit below, the agent gets every answered turn, and what a failed run did before it
failed: its finished replies, the tools it used and the names of the files it changed, not their
contents. It does not get a message that no model worked on, so send those again if you still want
them. A reply that was cut off before its first finished part does not count as work. If the run did
nothing else, neither the message nor that text is included, so copy what you need of it from the
timeline. Turns that an edit removed stay removed.

The text has a size limit, and an item that does not fit is left out whole. T3 Code first tries to
fit your newest message, the newest answer, your first message, and the newest tool result and file
change. The rest of the conversation follows, newest first, and then other tool activity. No item is
certain to fit, your first message included when it is very long. The text says how many items it
left out and names the latest of them. Attached files are not sent again. Put any instruction or
decision that the agent must have in the message you send in step 5, and keep that message short,
because a longer one leaves less room for history.

Nothing is deleted. The whole conversation stays in the T3 Code timeline, where the agent can read
left-out items with its `t3_thread_read` tool. The earlier Limbase threads stay as they were:
`limbase thread show <th id>` still opens the one from step 1. Bind to a new Limbase thread, not to
that one: Limbase can hold turns twice there, or turns that an edit removed, and would give them to
the agent again.

## Known costs

- An edit from an earlier message, or a compact that Claude Code did not take, starts a new Claude
  Code process from Limbase. So does a `/compact` whose view brings back an image or other media that
  the running Claude Code cannot restore in place: Claude Code takes the view, and the next message
  starts a new process under the same session id. Claude is told which background tasks stopped.
  Background work still running then, such as a background shell command,
  a dev server or a background subagent, stops. A restart of T3 Code stops it too, as on any Claude
  thread. A compact that Claude Code did not take also fails the step it happened in, with `limbase:
  stopped at view: the CLI did not compact at PostToolBatch`, and the agent hears at the next
  message that its background work stopped.
- On a machine with managed Claude Code settings, or a Team or Enterprise login, Claude Code skips
  the Limbase plugin, and every message fails with `limbase: stopped at view: the CLI skipped the
  host's plugin:` and Claude Code's reason.
- Several prompts that you send during a turn reach the model one tool call apart, in order.
- Limbase does not keep a subagent's messages. After an edit from an earlier message, a compact
  that Claude Code did not take, or a restart of T3 Code, T3 Code may not show the model of a
  subagent that ran before it. An ordinary compact does not change this.
- A turn whose previous session T3 Code could not resume continues the same Limbase thread in a
  fresh session. T3 Code's recovery text, the thread's history as a summary, is recorded in Limbase
  as a prompt, and the model works from that text until the next install.
