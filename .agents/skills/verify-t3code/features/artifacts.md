# Project Artifacts

Each project has one library of the things its agents and its user make: documents, checklists, CSVs, JSON, PDFs, images, other files, and compound sites. Every thread of the project sees the whole library, and another project never does. The library opens as a large modal over the live chat. It shows the project's folders or its recent artifacts, finds an artifact by title, path or description, and shows the one picked in a viewer that fits its kind. A Markdown checklist ticks in place, a text artifact edits in place, every change keeps its Git history, and an older version restores without losing the newer one. A chat reply's `t3-artifact://` link is a chip that opens its artifact. An agent's `artifact_show` opens the library on an artifact while the user looks at that agent's thread. **Save to Artifacts** copies an inline HTML page or a chat file attachment into the library.

## Sub-features

- `artifacts-open` opens the library over the chat from the **Artifacts** row at the foot of Thread Details, and closing it with `Back to <thread>` or Escape gives back the chat's scroll position, unsent draft and focus.
- `artifacts-project-only` shows one library per project: no thread or project switch, no attach or detach, and no attached count. The row reads `Artifacts` and, once the library loads, its total.
- `artifacts-shared` gives two threads of one project the same library, and a thread of another project a different one.
- `artifacts-focus` opens a named artifact focused, with the library hidden and **Show library** not pressed: a `t3-artifact://` chip, `artifact_show`, a viewer link and a promote toast's **Open**. The Thread Details row and the sidebar open browsing, with **Hide library** pressed. A narrow window always starts with the library hidden.
- `artifacts-navigate` arranges by **Folders** or **Recent**, filters as you type, replaces the document on one click, steps with **Previous artifact**, **Next artifact**, ArrowLeft and ArrowRight, hides the library, and widens to **Full width**. **Show library**, **Hide library** and **Full width** keep the line being read at the top of the document and keep an unsaved **Edit**.
- `artifacts-provenance` marks an artifact as one, not a project file: the chat chip has the library icon and the tooltip `Artifact in <project> · <path>`, the top bar shows the library icon and the project name, and the document's eyebrow reads `Artifact · <project> / <folders>` above its path.
- `artifacts-viewers` renders Markdown with live checkboxes, CSV as a table, JSON formatted, text as text, PDFs in T3's PDF viewer, images, and any other file as a card with its size, type, modified time and **Download**.
- `artifacts-site` shows a compound site as one **Site** artifact that runs in a sandboxed frame from a short-lived grant URL, lists its files read only under **Site files (N)**, and downloads as one `.zip`.
- `artifacts-edit` saves a ticked checkbox or an **Edit** in place against the revision it read. A change made meanwhile shows `This changed while you were editing.` with **Reload** and **Retry with my version**.
- `artifacts-history` lists the artifact's commits under **History**, shows an older one with a banner, and **Restore this version** saves it as the newest commit.
- `artifacts-manage` covers **New or upload** (write Markdown, HTML or text, upload files, or upload a zipped site), **Rename, move, or details**, **Delete from project…**, **Download**, **Open direct link** and **Copy link**.
- `artifacts-disk` marks an artifact whose files changed on disk outside T3 with **Edited on disk**.
- `artifacts-links` shows `[Title](t3-artifact://<key>)` in a reply as a chip that opens that artifact, copies back as the same Markdown, and shows a deleted artifact as `Title · missing`. `· missing` needs both the active and the archived list to have loaded without the key. A chip whose list could not be read stays a normal link, and opening it reads the library again.
- `artifacts-show` opens the library on what `artifact_show` names, with `Shown by <agent>`, only over that agent's thread on a visible page, and never over a library already open. A presentation made while the user was away never shows later.
- `artifacts-promote` saves an inline `html_render` page or a file attachment with **Save to Artifacts**, and its toast's **Open** shows the saved artifact.
- `artifacts-viewer-link` opens `/artifacts/<projectId>/<path>?id=<artifactId>` in a signed-in browser on that exact artifact.
- `artifacts-archive` archives one artifact from the `…` menu with an **Undo** toast. It leaves **Folders**, **Recent** and the row's count, the library's **Archived** row lists it, it opens read only with an `Archived artifact · …` eyebrow, a banner and **Restore**, its chat chip still opens it, and **Delete permanently…** is a separate confirmation.
- `artifacts-github` keeps an optional private GitHub backup under **GitHub backup** in the `…` menu, with **Push**, **Pull** and **Disconnect**.

## How to get to it (user POV)

- Thread Details, the **Artifacts** row at its foot.
- The sidebar, right-click a project folder, **Artifacts**.
- The sidebar's project picker, the library icon beside a project's settings icon.
- A `t3-artifact://` chip in a reply.
- A copied viewer link, opened in a signed-in browser.
- **Save to Artifacts** on an inline HTML page's hover toolbar, or beside a file attachment's **Download**.

## Driving it with t3v

Preconditions:

- The baseline from `README.md`, and two disposable git projects added with `node apps/server/src/bin.ts project add --base-dir .t3 <folder>`, here `family` and `work`.
- Two finished threads in `family` and one in `work`, on the free Replay provider: `node apps/server/src/bin.ts thread start --base-dir .t3 --provider devReplay --model multi-turn --title "<title>" --wait <folder> "go"`, titled `Patrick`, `Grocery run` and `Work notes`.
- For `artifacts-show`, `artifacts-links` and `artifacts-promote` from an agent, a real provider, because Replay never calls T3's MCP tools.
- `PROJECT` is `family`'s id, from `node $T3V outcome sql "select project_id from projection_projects where title = 'family'"`. The library is the Git repository `.t3/artifacts/projects/<PROJECT>/`, read with `git -C .t3/artifacts/projects/<PROJECT> log --oneline`.

- **Open.** Click `Patrick` in the sidebar, then `node $T3V browser click --role button --name-prefix "Artifacts"` in Thread Details. `browser wait --role dialog --name "Artifacts"` finds the library. Its text has no `Thread`, `Attach`, `Detach` or `attached`. `browser press Escape` closes it, and the draft typed before it opened is still in the composer.
- **New.** Open the library, click **New or upload**, keep **Write** and **Markdown**, fill **Folder** with `travel`, **File name** with `packing`, **Content** with `- [ ] Sunscreen`, and click **Create**. The heading reads `packing.md`. `git log` has `Create travel/packing.md` or the service's message for it.
- **Shared.** Open `Grocery run`'s library. `packing.md` is in **travel**. Open `Work notes`'s library. It shows `This project has no artifacts yet.`
- **Navigate.** In `family`'s library, click **Recent**, then type `pack` into **Find an artifact**: the count reads `1 of N match`. Click a row, press ArrowRight, and the heading changes. **Hide library** and **Full width** each change the layout, and **Show library** brings it back. Scroll a long Markdown artifact to a heading partway down, and the heading stays at the top through each toggle.
- **Focus.** Close the library and click a `t3-artifact://` chip. The library opens with no **Artifact library** sidebar, and **Show library** is not pressed. The eyebrow reads `ARTIFACT · FAMILY / …` and the path shows beside **Updated**.
- **Checklist.** Tick `Sunscreen`. `git log` gains a commit, and the box stays ticked after `browser goto /` and reopening.
- **Conflict.** With `packing.md` open, append a line to `.t3/artifacts/projects/<PROJECT>/travel/packing.md` and commit it in that repository with `git -C … commit -am elsewhere`, then tick a box in the open document. `This changed while you were editing.` shows. **Reload** shows the line just committed.
- **Edited on disk.** Append a line to the file again without committing. Reopen it, and **Edited on disk** shows beside the folder name.
- **History.** Click **History**, then the oldest commit. A banner reads `Viewing <sha> from …`. Click **Restore this version**. The banner goes, the first content shows, and `git log` gains a restore commit above the newer ones.
- **Upload.** t3v has no file chooser, so attach Playwright to the helper's browser with `chromium.connectOverCDP(<cdp from browser info>)` for this step. **New or upload**, **Upload files**, then `page.getByLabel("Files").setInputFiles([<a .pdf>, <a .png>])` and **Upload**. The PDF opens in T3's PDF viewer and the PNG as an image. **Upload site (.zip)** with `setInputFiles` on **Site .zip** and a zip of a folder holding `index.html` and `css/site.css` shows one **Site** artifact running in a frame. `page.getByTitle("<site title>")` has `sandbox` `allow-scripts allow-forms allow-popups allow-downloads`, no `srcdoc`, and a `src` under `/api/artifacts/serve/`. **Site files (2)** lists both files, read only, and **.zip** downloads the folder.
- **Manage.** In the `…` menu, **Rename, move, or details** with **Path** `archive/packing.md` and a description moves it into **archive** and shows the description. **Copy link** copies a `/artifacts/<PROJECT>/archive/packing.md?id=art_…` link, and `browser goto` that link opens the library on the artifact. **Delete from project…** asks once, with no detach option, and the artifact leaves the list.
- **Archive.** Keep a chip to `packing.md` in a reply, open it, and pick **Archive** in the `…` menu. The toast reads `Archived <title>` with **Undo**, the artifact leaves **Folders** and **Recent**, and the Thread Details row's count drops by one. `git log` has an archive commit, and its files sit under `.t3-artifacts/archive/<id>/`. Close the library and click the chip, now labelled `Archived artifact, <title>`. It opens focused with the eyebrow `ARCHIVED ARTIFACT · FAMILY / …`, the banner `Archived … · Read only`, no **Edit**, disabled checkboxes and a working **History**. **Show library** opens the **Archived** list with it selected. **Restore** brings it back to its old path and the chip becomes an ordinary one. Archive it again, write a new artifact at the same path, and **Restore**: a dialog offers `<name>-restored.md`, and restoring there keeps both. Archive it once more and use **Delete permanently…** from the **Archived** list. The list empties and the chip reads `<title> · missing`.
- **Unreadable list.** Keep a chip to an active artifact and one to `Old route`, archived, in a reply, then close the library. `chmod 000 .t3/artifacts/projects/<PROJECT>/.t3-artifacts/meta.json` and reload the page. Both chips stay normal links, with no `· missing`, and keep their `data-markdown-copy`. Click one: the library opens on `This artifact could not be opened` with `The artifact files could not be read on this server.`, no server path, and **Try again**. `chmod 644` the file and click **Try again**, and the artifact opens. For the archived list, `chmod 000 .t3/artifacts/projects/<PROJECT>/.t3-artifacts/archive` instead: `Old route` stays a link labelled `Artifact, Old route`, opening it shows the same read error rather than `no longer in Family`, and after `chmod 755` **Try again** opens it read only. A deleted artifact still reads `· missing`.
- **Agent.** In a thread of `family` on a real provider, send `Use tool_search to find artifact_write, write notes/plan.md with "# Plan" and a checklist, then call artifact_show on it and reply with its markdownLink.` and stay on the thread. The library opens on `Plan` with `Shown by <agent>`. Close it. The reply's chip opens the same artifact. Copy the reply, and the clipboard holds `[Plan](t3-artifact://…)`.
- **Away.** Send the same request, then click another thread before the turn ends. Nothing opens, and nothing opens when you come back. Send it with the library already open on another artifact, and the library stays where it was.
- **Isolation.** In `Work notes` on a real provider, ask the agent to `artifact_read` `notes/plan.md`. It finds nothing.
- **Promote.** In a thread with an inline `html_render` page, hover the page and click **Save to Artifacts**. The toast names the library, and **Open** shows the saved page. Attach a file to a message, send it, and click **Save to Artifacts** beside its **Download**.
- **GitHub.** **GitHub backup** says `Not backed up. Everything stays local.` Leave it unset unless the run has a throwaway GitHub org. With one, **Create private repo and back up**, **Push**, then **Disconnect**.

## Gotchas

- Replay turns never call MCP tools, so `artifact_show`, agent-written links and agent promotion need a real provider.
- A delivery grant lasts 15 minutes. A frame left open longer can fail to load a file it fetches late; reopen the artifact for a fresh grant.
- `artifact_show` is dropped, not queued, when the thread is not on screen, the page is hidden, or the library is open. A proof of `artifacts-show` keeps the thread on screen until the turn ends.
- An artifact created outside T3 has the key `path:<path>` until a change through T3 gives it an id. A `t3-artifact://path%3A…` link still resolves.
