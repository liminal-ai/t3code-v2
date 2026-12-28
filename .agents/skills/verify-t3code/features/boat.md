# Threads on a Boat VM

A new thread can run its commands on a rented VM, called a box. The thread, its agent and its worktree stay on the machine. The user picks **Boat** beside **New worktree** and, when the repo has templates, one of them. The details panel then shows the box and its few controls, and archiving or deleting the thread asks what to do with the box.

## Sub-features

- `boat-offer` lists **Boat** in the workspace menus of a new thread on a project that is one Git repository. It is never preselected. A repo Boat refuses shows the reason on a disabled option, and a machine without `lim-boat` does not list it.
- `boat-template` shows the default template once Boat is picked, and a menu with each template's label, description, `Default` and `Prepared` badges and its machine apart. A repo without templates shows no chip.
- `boat-launch` makes the worktree, skips the project's setup script, starts the box with its notes on the setup step, and only then starts the agent.
- `boat-refused-start` fails the launch with `lim-boat`'s words. The thread takes no message until **Retry start** or the run's **Retry** gets it a box.
- `boat-row` shows the box's state in the details panel, and in its popover the template, stop time, last sync and machine, with **Wake box**, **Set 2h left**, **Return results** and **Finish & stop** as the state allows.
- `boat-archive` and `boat-delete` ask before the last thread in the worktree is put away while a box exists, whichever thread started it. The worktree stays as long as the box does.
- `boat-move` refuses to take a thread out of its worktree while the box exists. After the box is deleted, a thread that moves is an ordinary one.

## How to get to it (user POV)

- Start a new thread in a Git project and open the workspace menu under the composer, `Current checkout`, or the same row in the details panel.
- On a Boat thread, click **Boat** at the foot of the details panel.
- Choose **Archive thread** or **Delete** in the thread's menu.

## Driving it with t3v

Preconditions:

- The dev server runs over the stand-in, never the real CLI. Before `up`, run `export FAKE_LIM_BOAT_DIR=<scratch>/fake-boat T3CODE_LIM_BOAT_BIN=$PWD/apps/server/testkit/fakeLimBoat.mjs`.
- A disposable Git project with one commit is added with `node apps/server/src/bin.ts project add --base-dir .t3 <folder>`.
- `CONTROL` is `$FAKE_LIM_BOAT_DIR/control.json`. Each write replaces the last, and `BoatControl` in `apps/server/testkit/BoatStandIn.ts` lists its fields. `boxes.json` beside it holds the boxes by worktree, and `calls.jsonl` every call.

- **Offer.** Run `browser click --role combobox --name "Workspace"`, then `browser click --role option --name-prefix "Boat"`. The chip reads `Boat`, and `Boat template: Node` appears beside it. `calls.jsonl` holds only `templates`, from the project's own folder.
- **Refused repo.** Write `{"approved":false}` to `CONTROL` and wait a minute, because the answer is kept that long. The option is disabled and says why.
- **No `lim-boat`.** Run `down`, then `up` with `T3CODE_LIM_BOAT_BIN=/nonexistent/lim-boat`. The workspace menu lists only `Current checkout` and `New worktree`.
- **Launch.** Write `{"delayMs":9000}` to `CONTROL`, pick `Replay (dev)`, send, and take a shot within 5 s. The setup step reads `Starting the Boat box` with the stand-in's notes, and the Boat row reads `Setup running…`. After it, the turn runs, and `calls.jsonl` has `start --template node` with the thread as owner.
- **Refused start.** Write `{"fail":{"start":{"exit":118,"stderr":"no template node"}}}`. The launch fails with those words and `(exit 118)`, and a second message is refused with `will not run on this machine instead`. Write `{}`, then choose **Retry start** in the Boat row, or **Retry** on the failed run. The refusal above the composer goes once the row reads `Running`.
- **Finish & stop.** Write `{"fail":{"finish":{"exit":125,"notes":"files the box changed:\n  M src/a.ts","stderr":"a command still runs"}}}` and choose **Finish & stop**. The popover shows all of that, says that the box and worktree stay, and says to check the worktree for files already written. Write `{}` and choose it again. The row reads `Stopping…`, then `Stopped`, with no stop time, and offers **Wake box**.
- **Archive.** Choose **Archive thread**. The dialog offers to finish and stop first while the box runs, and only to keep it once it is stopped. **Cancel** leaves the thread listed.
- **Delete.** Choose **Delete**, confirm, and keep the box. `git -C <project> worktree list` still lists the worktree, and no `Delete the worktree too?` appeared.
- **Shared box.** On a Boat thread, start another with **Previous worktree**. Delete the first: only the ordinary confirmation appears. Archive the second: the dialog asks about the box.
- **Move.** Choose **Move to project** on a Boat thread. The move fails, names the box and gives `lim-boat finish --discard`. Remove the box from `boxes.json` and move again: the Boat row goes, and `fork_settings` has no `boat` for the thread.
- **Proof.** `node $T3V outcome sql "select settings_json from fork_settings where scope='thread'"` shows `boat` with the template and box id and no live state. `grep discard $FAKE_LIM_BOAT_DIR/calls.jsonl` prints nothing.

## Gotchas

- `lim-boat` keeps a stopped box. To test a deleted one, remove its entry from `boxes.json`.
- The stand-in does not know `run`, so a real agent on it stops and reports that `lim-boat` failed. That is the right outcome: it must not build here instead.
- `demos/boat.demo.mjs` resets the stand-in for each recording. Export the same `FAKE_LIM_BOAT_DIR` for `demo.mjs record` as for the head's `up`. The base side needs neither variable.
- A shell inside a T3 thread exports `T3CODE_THREAD_ID`, which the stand-in records for `templates` too.
