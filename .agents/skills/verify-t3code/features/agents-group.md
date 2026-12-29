# Inbox and Agents

A user marks a long-running thread, such as a lead thread that delegates work, with **Promote to agent** from its menu. The thread leaves the thread list, now called **Inbox**, and joins **Agents**. Two icon buttons at the start of the search row switch the sidebar between the two views. **Agents** is one flat list of every agent from every project, in an order only the user changes, with a spinner or a status icon on each row. The details pane shows **Agent** with **Move to Inbox**, which the menu has too, and which makes it an ordinary thread again. **Hide agent** moves an agent to a collapsed **Hidden** section at the bottom of **Agents**, and one that needs the user shows in the main list until that clears.

## Sub-features

- `views-switch` puts an `Inbox | Agents` icon switch at the start of the search row, adding no height. Inbox is the default, and the last view is remembered across a reload.
- `views-cue` shows a quiet dot on the button not shown when its threads need the user, or a ring when some are only working, with the counts in its name and in a tooltip above it.
- `agents-mark` adds **Promote to agent** under **Pin** in the sidebar menu, and under **Pin thread** in the chat header's menu. The thread leaves every Inbox section and joins the end of **Agents**, from Active, Pinned or Settled.
- `agents-unmark` returns the thread to Inbox from **Move to Inbox** in the menu or on the `Agent` row of the details pane, and forgets its place and hiding.
- `agents-roster` lists every agent across projects as one flat list, with no Working or Settled sections. A run starting, ending or needing the user never moves a row.
- `agents-order` reorders by dragging a row up or down, or by Alt+Up and Alt+Down on a focused row. The order survives a reload, and an agent not yet placed goes last.
- `agents-hide` moves an agent to **Hidden** with **Hide agent**, and back to its place with **Unhide agent**. **Hidden** starts collapsed, shows a count, and goes away with nothing under it. The choice and the open or closed heading survive a reload.
- `agents-surface` lists a hidden agent once, in its own place in the main list, while it has an approval, a question, a user action, a guest request, a failure or a usage limit. The row has a crossed-out eye and names the reason, and its accessible name says `hidden agent`. Opening it does not resolve a request. It goes back by itself, unless the user unhides it.
- `agents-hidden-unread` counts finished turns not yet opened on the collapsed **Hidden** heading. Work and finished turns never bring a hidden agent back or light the `Agents` button.
- `agents-row` shows a spinner while an agent works, a status icon when it needs the user (approval, input, failed), a dot for a finished turn not yet opened, and no pin or settle button or pin indicator.
- `agents-card` shows a status card on hover or keyboard focus from what the sidebar already holds, and loads no thread.
- `agents-details` opens recent messages, open requests and background updates from the `Inspect re-entry for <title>` button on the row, as a popover, or a sheet on a phone. Only that loads the thread, and closing it stops the load.
- `agents-catch-up` shows what a model wrote while the user was away, on the card and in the details: goal, what changed since their last message, now, next, **Needs your decision** and **FYI** with source links. Open requests stay above it and come from the thread's records. **Generate** or **Refresh** writes one on request.
- `agents-cite` keeps a catch-up open on the words the card showed, and cites selected words or a whole part, with a comment, into that agent's unsent message. A newer catch-up waits behind **Show newer**.
- `agents-locked` keeps the menus and the pin and settle shortcuts from pinning, settling or snoozing an agent.
- `views-width` keeps a width for each view: Inbox opens at 256px and goes down to 224px, Agents opens at 224px and goes down to 200px. Dragging or double-clicking the edge changes only the view shown. On the macOS desktop app, Agents shows the `T3` mark without `Code` so it can stay narrower than Inbox.
- `views-scope` hides the project filter in Agents. Search there covers every project, and **New thread** and its shortcut ignore the Inbox filter, which stays set for Inbox.
- `views-links` keeps the view when a thread opens from a link or a search result. The thread is highlighted once the user switches to the view that lists it.

## How to get to it (user POV)

- Click the `Inbox` or `Agents` button at the start of the sidebar's search row.
- Right-click a thread row in the sidebar, or open the thread menu in the chat header, and choose `Promote to agent`.
- Choose `Move to Inbox` from the same menus, or on the `Agent` row of the details pane.
- Choose `Hide agent` or `Unhide agent` from the same menus, or from the command palette for the open thread. Click the `Hidden` heading at the bottom of Agents, or focus it and press the right or left arrow key.
- In Agents, drag a row up or down, or focus it and press Alt+Up or Alt+Down.
- Drag the sidebar's edge to resize the view shown, or double-click the edge to reset it.

## Driving it with t3v

Preconditions:

- `node $T3V doctor` prints no `FAIL`.
- Five finished threads in two disposable projects, made on the free Replay provider: `node apps/server/src/bin.ts thread start --base-dir .t3 --provider devReplay --model multi-turn --title "<title>" --wait <project folder> "go"`. `demos/agents-group.demo.mjs` exports a `seed` that builds `Platform lead`, `Infra lead` and `Fix checkout retry` in `core-api`, and `Web lead` and `Update release notes` in `web-app`, under `.t3/demo-projects/`, then marks `Platform lead` and `Web lead` as agents. The steps below name its threads.
- `Q` is the outcome query for one thread: `Q="select title, json_extract(payload_json,'\$.tags') tags, json_extract(payload_json,'\$.pinnedAt') pinned_at, json_extract(payload_json,'\$.settledOverride') settled_override from orchestration_v2_projection_threads where title = '<title>'"`, read with `node $T3V outcome sql "$Q"`.

The switch:

- **Default.** Run `node $T3V browser aria <dir>/switch`. `group "Sidebar view"` holds `button "Inbox" [pressed]` and `button "Agents"`, in the same row as `combobox "Search threads"`. `browser shot <dir>/inbox` shows the switch in the search row and no Agents shelf anywhere in the list.
- **Switch and remember.** Run `node $T3V browser click --role button --name-prefix "Agents"`, then `node $T3V browser goto /`. `browser aria` still shows `button "Agents" [pressed]`. Click `Inbox` to go back.
- **Cue.** In Inbox, start a question turn on an agent as in **Status** below. The Agents button's name becomes `Agents (1 need you)`, with a dot on its icon. `browser hover --role button --name-prefix "Agents ("` shows the same text in a tooltip above the button.

Mark, roster and unmark:

- **Mark.** Run `node $T3V browser click --role button --name-prefix "Infra lead," --button right`, check `node $T3V browser aria <dir>/menu` lists `menuitem "Promote to agent"` right after `menuitem "Pin"`, then run `node $T3V browser click --role menuitem --name "Promote to agent"`. The row leaves Inbox and no other Inbox row moves. The outcome query shows `tags` `["agent"]` and `pinned_at` set.
- **Roster.** Click `Agents`. `browser shot <dir>/agents` shows `Platform lead`, `Web lead` and `Infra lead` as one line each, from both projects, with no section headers, the newly marked agent last. The project filter button is gone from the search row.
- **Agent menu.** Right-click an agent row. The menu has `Hide agent`, `Move to Inbox`, rename and delete, and no `Pin`, `Unpin`, `Promote to agent`, `Settle` or `Snooze`. The chat header's menu for the same thread has no `Pin thread`, `Unpin thread`, `Settle thread` or `Auto-settle behavior` either.
- **Details.** Click an agent row to open it. The details pane has an `Agent` row with a button named `Move to Inbox`. A pane closed on a thread stays closed for that thread, so press `node $T3V browser click --role button --name "Toggle thread details panel"` when the row is missing.
- **Unmark.** Run `node $T3V browser click --role button --name "Move to Inbox"`, or choose `Move to Inbox` from the menu. The row leaves Agents and is back in Inbox, and the outcome query shows `tags` `[]` and `pinned_at` `null`. Mark it again, and it joins the end of Agents.
- **Mark from Settled.** In Inbox, settle `Fix checkout retry` from its menu, expand `Settled` with `browser click --role button --name-prefix "Settled "`, right-click the row and choose `Promote to agent`. It moves straight into Agents, and the outcome query shows `settled_override` `active`, `pinned_at` set and `tags` `["agent"]`.

Order and status:

- **Drag.** In Agents, run `node $T3V browser drag --role button --name-prefix "Infra lead," --to-role button --to-name-prefix "Platform lead,"`. Infra lead is now first. Run `browser goto /`, and the order holds.
- **Keyboard.** Right-click `Web lead,`, press `node $T3V browser press Escape`, which leaves focus on the row, then `browser press Alt+ArrowUp`. Web lead moves up one place and keeps focus, and a screen reader hears `Web lead moved to <n> of <total>`. `Alt+ArrowDown` moves it back.
- **Status.** Read an agent's id with `node $T3V outcome sql "select thread_id from orchestration_v2_projection_threads where title = 'Web lead'"`. Run `node apps/server/src/bin.ts thread configure --base-dir .t3 <id> --provider devReplay --model question` and `node apps/server/src/bin.ts thread send --base-dir .t3 <id> "go" --fresh`. Web lead's row shows the input icon in its status slot and stays in place. For a spinner, configure `Platform lead` with `--model bench-stream` and send it a turn: the row spins in place, then ends with a dot until it is opened. No row moves in either case.

Hide, interruption and return, with `Platform lead`, `Web lead` and `Infra lead` marked in that order and none of them waiting. `demos/hidden-agents.demo.mjs` plays the menu choices, the question and the return with its own threads:

- **Hide.** Right-click `Web lead,` and choose `Hide agent`. The row leaves the list, and `button "Hidden 1"` appears at the bottom, collapsed. The outcome query for `Web lead` is unchanged: hiding writes nothing on the server. `browser goto /`, and the row is still hidden. Click `Hidden`, and the row lists under it. Click it again.
- **Interruption.** Start a question turn on `Web lead` as in **Status**. It lists between `Platform lead` and `Infra lead` with a crossed-out eye, `Input` and the question icon, named `Web lead, Input, hidden agent, web-app`, and `Hidden` is gone. In Inbox the switch says `Agents (1 need you)`. Open the thread and run `browser goto /`: the row stays.
- **Return.** Answer the question in the thread. The row leaves the main list and lists under `Hidden 1`, there while its thread is open and only the count after that.
- **Unread.** Open another thread, then send `Web lead` a `multi-turn` turn. The row never comes back, and the heading becomes `Hidden 1 unread 1`. Expand it, and the row shows a dot instead. From Inbox, the `Agents` button has no dot for it.
- **Failure.** Configure `Web lead` with `--model retired-model`, which Replay does not have, and send it a turn. The run fails, and the row comes back with a red alert icon and `Failed`, not a question mark. Open it, and it returns to `Hidden`.
- **Order.** Hide `Web lead`, focus `Platform lead` and press `Alt+ArrowDown`. It moves below `Infra lead`, a screen reader hears `moved to 2 of 2`, and `Web lead` keeps its place when you unhide it. Dragging a row onto one under `Hidden` keeps it in the main list.
- **All hidden.** Hide every agent. The list says `All agents are hidden` over the `Hidden` heading. Focus the heading and press `ArrowRight`, `ArrowDown` and `Shift+F10`: the menu offers `Unhide agent`.

Card and details, with `Web lead` waiting on its question from **Status**:

- **Card.** Run `node $T3V browser hover --role button --name-prefix "Web lead,"` and `browser wait --text "Status only"`. The card says `Question open since <time>` and names no question. Watch the page's WebSocket: no `subscribeThread` request leaves it, however long the pointer rests.
- **Details.** Run `node $T3V browser click --role button --name "Inspect re-entry for Web lead"`. One `subscribeThread` request leaves the page. **Open requests** holds the question's text, and **Latest conversation** the message that started the run with `No reply recorded`. Everything the card called open is still listed: work the agent marked as the user's to finish, a secret card or a link card shows beside the question, not instead of it. The page stays where it was. `browser press Escape` closes the panel, returns focus to the button, and sends an `Interrupt` for that request.
- **Open original.** Open the details of `Platform lead` and click `button "Open original messages"`. The thread opens with the reply's words highlighted, and no `The quoted text has changed` warning. `Web lead` has no reply, so there the button is named `Open thread`, as is the one in the panel's footer. Pick the one in the conversation with `browser click --role button --name "Open thread" --in "No reply recorded"`.
- **Catch-up.** A thread on Replay cannot write one, which proves the failure: in the details, click `button "Generate"`, and `alert` says `No catch-up was written` with the reason, while the messages stay in view. For a real one, pin a thread on a signed-in provider with a cheap model, start the server with `T3_AGENT_CATCHUP_IDLE_MINUTES=1`, send it a turn and wait two minutes, or click `Generate`. The card then says `Catch-up through <time>`, and hovering sends no `subscribeThread`. `browser click --role button --name-prefix "View source"` opens the thread with the cited words highlighted, and `Open thread` puts the focus in the composer. Send a message, and the catch-up is gone. `ls <state dir>/fork/agent-catchup` lists one JSON file per thread.
- **Cite.** `demos/agent-catch-up-cite.demo.mjs` exports a `seed` that spends no model: `Shipping lead` runs on `demos/scripted-agent.mjs`, a local ACP agent whose replies and catch-ups come from a file. It leaves `Nice work on the labels.` unsent there and another thread on screen. Hover the row and click `button "Keep open to cite"`. The panel shows the card's words, `Waiting for you` first. Drag over some of them, click `button "Cite selection in composer"`, type a question and press Enter. The panel says `Added to Shipping lead’s draft, not sent`, and the thread on screen and its message have not changed. `Open draft` shows the earlier note, the quote headed `Generated catch-up by <model>`, and the question under it. Nothing was sent: the outcome table's messages are the same until you press Enter. For the keyboard, focus the row, press Tab and Enter, then Tab to `button "Cite Waiting for you"`.
- **Comment under way.** Type a comment, then press Tab until `combobox "Search threads"` has the focus and type words no agent matches. Do it again with the window narrowed from 1440 to 730 pixels and back. Each time the panel goes, a toast says `Added to Shipping lead’s draft, not sent`, and the draft holds the quote and the comment once.
- **Draft behind a question.** Give the agent a question as in **Status**, cite something and save. The button is `Show draft`, not `Open draft`. It lists the whole draft under `region "Unsent message"`, and the thread on screen does not change. `Open thread to answer` shows the question, and once you answer it the message box shows the same draft. Choosing an answer submits it, and the send button is then named `Submit message`, so a second click on a name that starts with `Submit` sends the draft.
- **Background updates.** An agent with a real provider that delegates a task shows `Delegated task "<title>" finished` with its reply under **Background updates**, and its last exchange with you stays under **Latest conversation**. Replay cannot delegate, so this needs a paid turn.

Width, scope and links:

- **Widths.** Run `node $T3V browser shot <dir>/width-agents` in Agents and `<dir>/width-inbox` in Inbox. Agents is narrower. Drag `button "Resize Sidebar"` left in Agents: it stops at 200px, the search placeholder still shows whole, and Inbox keeps its own width when you switch back.
- **Search.** In Agents, run `node $T3V browser fill --role combobox --name "Search threads" --value "lead"`. The results cover both projects. Switching views clears the search.
- **New thread.** In Inbox, run `node $T3V browser click --role combobox --name "Projects"`, then `browser click --role option --name-prefix "core-api"`. The combobox is now named `Projects: core-api`. Switch to Agents and click `button "New thread"`, or press `Control+Shift+o`. The command palette opens on its project list instead of starting in core-api. Press `Escape` twice: the first goes back from the project list to the palette, and the second closes it. Switch to Inbox, and the filter is still `core-api`. Clear it with `button "Show all projects"`.
- **Links.** In Agents, open a plain thread from a search result. The view stays Agents. Switch to Inbox, and the thread's row is highlighted.
- **Locked shortcuts.** Open an agent, then press `Control+Shift+p` and `Control+Shift+s`. The outcome query still shows `pinned_at` set, `settled_override` `null` and `tags` `["agent"]`. On macOS the keys are `Meta+Shift+p` and `Meta+Shift+s`.

## Gotchas

- To check Cite across machines, add a second dev server in **Settings > Environments** by its web origin, not its server port: a dev server refuses other origins, and Vite's proxy does not.
- The switch buttons are named `Inbox` and `Agents`, plus a count in parentheses when the other view has a cue, so target them with `--name-prefix`.
- A row's accessible name is `<title>, <status>, <project>`, or `<title>, <project>` with no status, so target it with `--name-prefix "<title>,"`.
- **Promote to agent** pins first, then tags. **Move to Inbox** removes the tag, then unpins. When the second command fails, the thread is left in **Pinned** in Inbox, plain, and the outcome query shows the pin without the tag or the reverse.
- The view, the agent order, the hidden agents, whether **Hidden** is open and the Agents width live in the browser profile's localStorage under `t3code:sidebar:mode`, `t3code:sidebar:agent-order`, `t3code:sidebar:hidden-agents`, `t3code:sidebar:hidden-agents-expanded` and `t3code:sidebar:agents-width`, so they survive `browser close` and `browser open`. Click `Inbox` before a recipe that expects the thread list.
- `hideTaggedThreads` set to `true` together with `agent` in `hiddenThreadTags` hides every agent thread, and Agents is empty. Neither key alone does. Set them back after a hidden-tag check.
- t3v drives a web browser, which always shows the whole `T3 Code` brand. The narrower Agents brand row exists only beside the macOS window buttons in the desktop app, so check it there by eye.
- `browser drag` refuses a target that is off screen.
- The dev server adds the checkout's `apps/server` as a project named `server` at every start. Its rows show the checkout's real branch and pull request, so screenshots for a review or a video use the seeded demo projects.
