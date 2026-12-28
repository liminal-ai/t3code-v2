import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const PROJECTS = ["core-api", "web-app"];
const THREADS_OLDEST_FIRST = [
  ["core-api", "Platform lead"],
  ["web-app", "Web lead"],
  ["core-api", "Infra lead"],
  ["core-api", "Fix checkout retry"],
  ["web-app", "Update release notes"],
];
const SEEDED_AGENTS = ["Platform lead", "Web lead"];
const WORKING = ["Platform lead", "Infra lead", "Fix checkout retry"];
// Parked here, the cursor is in the chat pane, clear of every sidebar control.
const PARK = { x: 680, y: 160 };

const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
const row = (title) => `role=button[name=/^${title},/]`;
const INBOX = '[data-sidebar-mode="inbox"]';
const AGENTS = '[data-sidebar-mode="agents"]';
const SWITCH = "[data-sidebar-mode-switch]";
const SIDEBAR = 'role=navigation[name="Threads"]';
const RESIZE = 'role=button[name="Resize Sidebar"]';
const SHELF_HEADER = "role=button[name=/^Agents \\d/]";
const PIN_AS_AGENT = "role=menuitem[name=/^(Promote to|Pin as) agent$/]";

export async function seed({ page, t3v, checkout }) {
  const cli = (...args) =>
    execFile(process.execPath, ["apps/server/src/bin.ts", ...args, "--base-dir", ".t3"], {
      cwd: checkout,
      maxBuffer: 1 << 22,
    });
  const query = async (sql) => JSON.parse(await t3v("outcome", "sql", sql));
  const projectFolder = (name) => NodePath.join(checkout, ".t3", "demo-projects", name);

  // Removing a project removes its threads, so every recording starts from the same five.
  const owned = [NodePath.join(checkout, "apps", "server"), ...PROJECTS.map(projectFolder)];
  const present = await query(
    `select workspace_root from projection_projects where deleted_at is null and workspace_root in (${owned.map(sqlString).join(", ")})`,
  );
  for (const project of present) await cli("project", "remove", project.workspace_root, "--force");
  for (const name of PROJECTS) {
    await initOwnRepository(projectFolder(name));
    await cli("project", "add", projectFolder(name), "--title", name);
  }
  for (const [project, title] of THREADS_OLDEST_FIRST) {
    await cli(
      "thread",
      "start",
      projectFolder(project),
      "Review the next task.",
      "--title",
      title,
      "--provider",
      "devReplay",
      "--model",
      "multi-turn",
      "--wait",
    );
  }
  const ids = Object.fromEntries(
    (
      await query(
        "select title, thread_id from orchestration_v2_projection_threads where deleted_at is null",
      )
    ).map((thread) => [thread.title, thread.thread_id]),
  );

  await page.evaluate(() => {
    localStorage.setItem("chat_thread_sidebar_width", "256");
    localStorage.setItem("t3code:sidebar:agents-width", "224");
    localStorage.setItem("t3code:sidebar:mode", JSON.stringify("inbox"));
    localStorage.removeItem("t3code:sidebar:agent-order");
    localStorage.setItem("t3code:sidebar:agents-expanded", "true");
    localStorage.setItem("t3code:sidebar:working-expanded", "true");
  });
  await page.goto(new URL("/", page.url()).href);
  await page.locator(SIDEBAR).waitFor();
  await page.locator(row(SEEDED_AGENTS[0])).waitFor();
  // The list re-renders while the first snapshots land, which closes an open menu.
  await page.waitForTimeout(1400);
  const isAgent = async (title) => {
    const [thread] = await query(
      `select json_extract(payload_json, '$.tags') tags from orchestration_v2_projection_threads where deleted_at is null and title = ${sqlString(title)}`,
    );
    return String(thread?.tags ?? "").includes('"agent"');
  };
  for (const title of SEEDED_AGENTS) {
    for (let attempt = 1; !(await isAgent(title)); attempt++) {
      if (attempt > 3) throw new Error(`Promote to agent did not tag ${title}`);
      await page.keyboard.press("Escape");
      await page.locator(row(title)).click({ button: "right" });
      await page
        .locator(PIN_AS_AGENT)
        .click({ force: true, timeout: 5000 })
        .catch(() => {});
      for (let wait = 0; wait < 10 && !(await isAgent(title)); wait++) {
        await page.waitForTimeout(300);
      }
    }
  }

  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  const closeDetails = async () => {
    if ((await details.getAttribute("aria-pressed")) === "true") await details.click();
  };
  await page.locator(row("Update release notes")).click();
  await closeDetails();

  // Only the head has the switch. There, Web lead waits on a question while the rest stream.
  const head = (await page.locator(AGENTS).count()) > 0;
  if (head) {
    for (const title of WORKING) {
      await cli(
        "thread",
        "configure",
        ids[title],
        "--provider",
        "devReplay",
        "--model",
        "bench-stream",
      );
    }
    await cli(
      "thread",
      "configure",
      ids["Web lead"],
      "--provider",
      "devReplay",
      "--model",
      "question",
    );
    await cli("thread", "send", ids["Web lead"], "Review the next task.", "--fresh");
    await page.locator(AGENTS).click();
    await page.locator(row("Web lead")).click();
    await page.getByRole("button", { name: "Fixture", exact: true }).waitFor();
    await closeDetails();
    await page.locator(INBOX).click();
    await page.locator(row("Update release notes")).click();
  }

  installSceneHooks({ page, cli, ids });
}

/**
 * Gives the scenes what the engine's click, hover, press and scroll cannot do: start live work,
 * drag a row, drag the sidebar edge and park the cursor. Each hook is a function key.
 */
function installSceneHooks({ page, cli, ids }) {
  const cursor = { x: 0, y: 0 };
  const move = page.mouse.move.bind(page.mouse);
  page.mouse.move = async (x, y, options) => {
    await move(x, y, options);
    cursor.x = x;
    cursor.y = y;
  };
  // From the search row, rise into the empty band under the title bar before crossing, so the
  // cursor passes no tooltip or row while the switch's tooltip is warm enough to open the next
  // one at once. From a row, crossing at the same height leaves the sidebar through that row only.
  const park = async () => {
    const header = await page.locator(SWITCH).boundingBox();
    if (header && cursor.y < header.y + header.height + 4) {
      await page.mouse.move(cursor.x, header.y - 8, { steps: 8 });
    }
    await page.mouse.move(PARK.x, cursor.y, { steps: 20 });
    await page.mouse.move(PARK.x, PARK.y, { steps: 10 });
  };
  const click = page.mouse.click.bind(page.mouse);
  page.mouse.click = async (x, y, options) => {
    await click(x, y, options);
    if ((options?.button ?? "left") === "left") await park();
  };
  // A row drag reads slowly enough to follow. The rail drag is quick and leaves the cursor on the
  // rail, so the hover that follows it starts on time.
  const ROW_DRAG = { approach: 20, travel: 40, holdMs: 350, settleMs: 400, park: true };
  const RAIL_DRAG = { approach: 12, travel: 20, holdMs: 100, settleMs: 150, park: false };
  const drag = async (source, { dx = 0, target, pace }) => {
    const from = await page.locator(source).first().boundingBox();
    const to = target ? await page.locator(target).first().boundingBox() : null;
    const x = from.x + from.width / 2;
    const y = from.y + from.height / 2;
    await page.mouse.move(x, y, { steps: pace.approach });
    await page.mouse.down();
    await page.mouse.move(x + 8, y, { steps: 5 });
    await page.waitForTimeout(180);
    await page.mouse.move(to ? to.x + to.width / 2 : x + dx, to ? to.y + to.height / 2 : y, {
      steps: pace.travel,
    });
    await page.waitForTimeout(pace.holdMs);
    await page.mouse.up();
    await page.waitForTimeout(pace.settleMs);
    if (pace.park) await park();
  };
  const hooks = {
    F8: async () => {
      await Promise.all(
        WORKING.map((title) =>
          cli("thread", "send", ids[title], "Review the next task.", "--fresh"),
        ),
      );
      await page.waitForTimeout(600);
    },
    F9: () => drag(row("Infra lead"), { target: row("Platform lead"), pace: ROW_DRAG }),
    F10: () => drag(RESIZE, { dx: -80, pace: RAIL_DRAG }),
    F12: park,
  };
  const press = page.keyboard.press.bind(page.keyboard);
  page.keyboard.press = (key, options) => (hooks[key] ? hooks[key]() : press(key, options));
}

async function initOwnRepository(folder) {
  NodeFS.mkdirSync(folder, { recursive: true });
  if (NodeFS.existsSync(NodePath.join(folder, ".git"))) return;
  const git = (...args) => execFile("git", args, { cwd: folder });
  await git("init", "-q", "-b", "main");
  await git(
    "-c",
    "user.name=Demo",
    "-c",
    "user.email=demo@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Start",
  );
}

export default {
  before: [
    {
      id: "combined-shelf",
      say: "Agents share the old Inbox. Platform and Web sit in a bottom shelf, while Infra is still mixed with tasks.",
      caption: "Agents mixed with tasks",
      ready: row("Infra lead"),
      highlight: [row("Infra lead"), SHELF_HEADER],
      steps: [{ atMs: 2300, action: "hover", target: SHELF_HEADER }],
      tailMs: 1000,
    },
  ],
  after: [
    {
      id: "promote",
      say: "Promote Infra to an agent. It leaves Inbox immediately and keeps the tasks in place.",
      caption: "Promote without crowding Inbox",
      ready: row("Infra lead"),
      highlight: [row("Infra lead"), SWITCH, PIN_AS_AGENT],
      steps: [
        { atMs: 800, action: "click", target: row("Infra lead"), button: "right" },
        { atMs: 2000, action: "click", target: PIN_AS_AGENT },
      ],
      tailMs: 1000,
    },
    {
      id: "switch",
      say: "Switch to Agents. Its remembered width is narrower, with one flat roster across both projects.",
      caption: "One compact agent roster",
      ready: AGENTS,
      highlight: [SWITCH],
      steps: [{ atMs: 1400, action: "click", target: AGENTS }],
      tailMs: 1000,
    },
    {
      id: "live-stable",
      say: "Platform and Infra work together while Web needs an answer. Inbox stays quietly active, and dragging Infra sets the order.",
      caption: "Live work stable rows",
      ready: row("Web lead"),
      highlight: [row("Platform lead"), row("Infra lead"), row("Web lead"), INBOX],
      steps: [
        { atMs: 200, action: "press", key: "F8" },
        { atMs: 1400, action: "click", target: row("Web lead") },
        { atMs: 5900, action: "press", key: "F9" },
      ],
      tailMs: 1200,
      key: true,
    },
    {
      id: "narrow",
      say: "Narrow it to two hundred pixels. Names, spinners, the question mark, and the Inbox cue stay readable.",
      caption: "Narrow and still legible",
      ready: RESIZE,
      highlight: [SIDEBAR, INBOX],
      steps: [
        { atMs: 300, action: "press", key: "F10" },
        { atMs: 2200, action: "hover", target: INBOX },
        { atMs: 5600, action: "press", key: "F12" },
      ],
      tailMs: 1000,
    },
    {
      id: "return",
      say: "Return to Inbox and its wider saved width. The native task list is intact, with agents kept out.",
      caption: "Inbox keeps its shape",
      ready: INBOX,
      highlight: [SWITCH, row("Fix checkout retry"), row("Update release notes")],
      steps: [{ atMs: 1600, action: "click", target: INBOX }],
      tailMs: 1000,
    },
  ],
};
