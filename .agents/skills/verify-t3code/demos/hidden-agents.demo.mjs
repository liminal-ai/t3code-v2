import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const PROJECTS = ["core-api", "web-app"];
const AGENTS_IN_ORDER = [
  ["core-api", "Platform lead"],
  ["web-app", "Release observer"],
  ["web-app", "Web lead"],
  ["core-api", "Cost observer"],
  ["core-api", "Infra lead"],
];
const ASKS = "Release observer";
const STARTS_HIDDEN = "Cost observer";
const LEAVES = "Infra lead";
const OPEN = "Platform lead";
// Parked here, the cursor is in the chat pane, clear of every sidebar control and hover card.
const PARK = { x: 760, y: 700 };

const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
const row = (title) => `role=button[name=/^${title},/]`;
const INBOX = '[data-sidebar-mode="inbox"]';
const AGENTS = '[data-sidebar-mode="agents"]';
const SIDEBAR = 'role=navigation[name="Threads"]';
const HIDDEN = "role=button[name=/^Hidden /]";
// The merge base still says Pin as agent.
const PROMOTE = "role=menuitem[name=/^(Promote to|Pin as) agent$/]";
const HIDE = 'role=menuitem[name="Hide agent"]';
const MOVE_TO_INBOX = 'role=menuitem[name="Move to Inbox"]';
const UNPIN_BEFORE = 'role=menuitem[name="Unpin agent"]';
const ANSWER = "role=button[name=/^Strict schemas/]";

// Inbox cards name the machine, so start both dev servers with T3CODE_ENVIRONMENT_LABEL=demo-box.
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
  for (const [project, title] of AGENTS_IN_ORDER) {
    await cli(
      "thread",
      "start",
      projectFolder(project),
      "Check in on your work.",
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
    localStorage.setItem("t3code:sidebar:agents-width", "264");
    localStorage.setItem("t3code:sidebar:mode", JSON.stringify("inbox"));
    for (const key of ["agent-order", "hidden-agents", "hidden-agents-expanded"]) {
      localStorage.removeItem(`t3code:sidebar:${key}`);
    }
  });
  await page.goto(new URL("/", page.url()).href);
  await page.locator(SIDEBAR).waitFor();
  await page.locator(row(OPEN)).waitFor();
  // The list re-renders while the first snapshots land, which closes an open menu.
  await page.waitForTimeout(1400);
  const isAgent = async (title) => {
    const [thread] = await query(
      `select json_extract(payload_json, '$.tags') tags from orchestration_v2_projection_threads where deleted_at is null and title = ${sqlString(title)}`,
    );
    return String(thread?.tags ?? "").includes('"agent"');
  };
  for (const [, title] of AGENTS_IN_ORDER) {
    for (let attempt = 1; !(await isAgent(title)); attempt++) {
      if (attempt > 3) throw new Error(`Promote to agent did not tag ${title}`);
      await page.keyboard.press("Escape");
      await page.locator(row(title)).click({ button: "right" });
      await page
        .locator(PROMOTE)
        .click({ force: true, timeout: 5000 })
        .catch(() => {});
      for (let wait = 0; wait < 10 && !(await isAgent(title)); wait++) {
        await page.waitForTimeout(300);
      }
    }
  }

  // Open each agent once, so no row starts with an unread dot. The story starts on a lead. Each
  // thread keeps its own details panel, which would cover the chat, so close it on every one.
  await page.locator(AGENTS).click();
  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  for (const title of [...AGENTS_IN_ORDER.map(([, title]) => title), OPEN]) {
    await page.locator(row(title)).click();
    await page.waitForTimeout(900);
    if ((await details.getAttribute("aria-pressed")) === "true") await details.click();
  }

  // Only the head can hide. There, one observer starts out hidden.
  await page.locator(row(STARTS_HIDDEN)).click({ button: "right" });
  if ((await page.locator(HIDE).count()) > 0) await page.locator(HIDE).click();
  else await page.keyboard.press("Escape");
  await page.mouse.move(PARK.x, PARK.y);
  await page.waitForTimeout(600);

  await installSceneHooks({ page, cli, ids });
}

/** Starts the hidden observer's question on F9, and parks the cursor after every left click. */
async function installSceneHooks({ page, cli, ids }) {
  const park = () => page.mouse.move(PARK.x, PARK.y, { steps: 20 });
  const click = page.mouse.click.bind(page.mouse);
  page.mouse.click = async (x, y, options) => {
    await click(x, y, options);
    if ((options?.button ?? "left") === "left") await park();
  };
  // Set the model ahead of the run, so the question comes on time with the narration.
  await cli("thread", "configure", ids[ASKS], "--provider", "devReplay", "--model", "question");
  const press = page.keyboard.press.bind(page.keyboard);
  page.keyboard.press = (key, options) =>
    key === "F9"
      ? cli("thread", "send", ids[ASKS], "Check in on your work.", "--fresh")
      : press(key, options);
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
      id: "one-way-out",
      say: "Today, the only way to clear an observer out of this list is Unpin agent. The name does not say where it goes.",
      caption: "Unpin agent, but to where?",
      ready: row(ASKS),
      highlight: [row(ASKS), UNPIN_BEFORE],
      steps: [{ atMs: 1500, action: "click", target: row(ASKS), button: "right" }],
      tailMs: 1000,
    },
  ],
  after: [
    {
      id: "choices",
      say: "Now the menu has two clear choices. Hide agent keeps it in Agents, out of the way, and Move to Inbox takes it out of Agents.",
      caption: "Hide it, or move it",
      ready: row(ASKS),
      highlight: [HIDE, MOVE_TO_INBOX],
      steps: [{ atMs: 400, action: "click", target: row(ASKS), button: "right" }],
      tailMs: 1000,
    },
    {
      id: "hide",
      say: "Hide this observer. It goes into Hidden, which stays closed at the bottom.",
      caption: "Hidden, but still an agent",
      ready: HIDE,
      highlight: [HIDE, HIDDEN],
      steps: [{ atMs: 700, action: "click", target: HIDE }],
      tailMs: 1000,
    },
    {
      id: "move",
      say: "Move this lead to Inbox instead. It leaves Agents, and there it is in Inbox, an ordinary thread again.",
      caption: "Out of Agents, into Inbox",
      ready: row(LEAVES),
      highlight: [row(LEAVES), MOVE_TO_INBOX],
      steps: [
        { atMs: 300, action: "click", target: row(LEAVES), button: "right" },
        { atMs: 1500, action: "click", target: MOVE_TO_INBOX },
        { atMs: 3300, action: "click", target: INBOX },
      ],
      tailMs: 1300,
    },
    {
      id: "interrupt",
      say: "Back in Agents, the hidden observer now has a question. It returns to its usual place, marked as hidden, and says Input.",
      caption: "A question brings it back",
      ready: AGENTS,
      highlight: [row(ASKS)],
      steps: [
        { atMs: 100, action: "click", target: AGENTS },
        { atMs: 700, action: "press", key: "F9" },
      ],
      tailMs: 1300,
      key: true,
    },
    {
      id: "answer",
      say: "Opening it does not clear the question. Answer it, and it goes back to Hidden on its own.",
      caption: "Answered, and hidden again",
      ready: row(ASKS),
      highlight: [row(ASKS), ANSWER, HIDDEN],
      steps: [
        { atMs: 200, action: "click", target: row(ASKS) },
        { atMs: 2700, action: "click", target: ANSWER },
        { atMs: 5200, action: "click", target: row(OPEN) },
      ],
      tailMs: 1300,
    },
  ],
};
