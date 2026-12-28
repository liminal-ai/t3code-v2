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
const FAILS = "Cost observer";
const OPEN = "Platform lead";
// Parked here, the cursor is in the chat pane, clear of every sidebar control and hover card.
const PARK = { x: 760, y: 700 };

const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
const row = (title) => `role=button[name=/^${title},/]`;
const AGENTS = '[data-sidebar-mode="agents"]';
const SIDEBAR = 'role=navigation[name="Threads"]';
const HIDDEN = "role=button[name=/^Hidden /]";
// The merge base still says Pin as agent.
const PROMOTE = "role=menuitem[name=/^(Promote to|Pin as) agent$/]";
const HIDE = 'role=menuitem[name="Hide agent"]';
const ANSWER = "role=button[name=/^Strict schemas/]";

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
  // thread keeps its own details panel, which names this machine, so close it on every one.
  await page.locator(AGENTS).click();
  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  for (const title of [...AGENTS_IN_ORDER.map(([, title]) => title), OPEN]) {
    await page.locator(row(title)).click();
    await page.waitForTimeout(900);
    if ((await details.getAttribute("aria-pressed")) === "true") await details.click();
  }

  // Only the head can hide. There, one observer starts out hidden.
  await page.locator(row(FAILS)).click({ button: "right" });
  if ((await page.locator(HIDE).count()) > 0) await page.locator(HIDE).click();
  else await page.keyboard.press("Escape");
  await page.mouse.move(PARK.x, PARK.y);
  await page.waitForTimeout(600);

  await installSceneHooks({ page, cli, ids });
}

/** Starts an observer's next run on a function key, and parks the cursor after every left click. */
async function installSceneHooks({ page, cli, ids }) {
  const park = () => page.mouse.move(PARK.x, PARK.y, { steps: 20 });
  const click = page.mouse.click.bind(page.mouse);
  page.mouse.click = async (x, y, options) => {
    await click(x, y, options);
    if ((options?.button ?? "left") === "left") await park();
  };
  const configure = (title, model) =>
    cli("thread", "configure", ids[title], "--provider", "devReplay", "--model", model);
  const send = (title) => cli("thread", "send", ids[title], "Check in on your work.", "--fresh");
  // Replay has no such model, so the run fails. Each model is set ahead of its run, so the run
  // starts on time with the narration.
  await configure(FAILS, "retired-model");
  const hooks = {
    F8: async () => {
      await send(ASKS);
      await page.waitForTimeout(1500);
      await configure(ASKS, "question");
    },
    F9: () => send(ASKS),
    F10: () => send(FAILS),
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
      id: "mixed",
      say: "Today, observers that rarely need you sit in the same list as the leads you work with every day.",
      caption: "Observers crowd the daily list",
      ready: row(ASKS),
      highlight: [row(ASKS), row(FAILS)],
      tailMs: 900,
    },
  ],
  after: [
    {
      id: "hide",
      say: "Now you can hide one from its menu. It moves to Hidden, which stays closed at the bottom of the list.",
      caption: "Hide an observer",
      ready: row(ASKS),
      highlight: [row(ASKS), HIDE, HIDDEN],
      steps: [
        { atMs: 700, action: "click", target: row(ASKS), button: "right" },
        { atMs: 2100, action: "click", target: HIDE },
      ],
      tailMs: 1000,
    },
    {
      id: "routine",
      say: "It keeps working as before. A routine update only adds a small unread count, and nothing jumps back.",
      caption: "Routine updates stay quiet",
      ready: HIDDEN,
      highlight: [HIDDEN],
      steps: [{ atMs: 300, action: "press", key: "F8" }],
      tailMs: 1500,
    },
    {
      id: "interrupt",
      say: "This time it has a question. It comes back to its usual place, marked as hidden, and says it needs your input.",
      caption: "A question brings it back",
      ready: HIDDEN,
      highlight: [row(ASKS)],
      steps: [{ atMs: 200, action: "press", key: "F9" }],
      tailMs: 1500,
      key: true,
    },
    {
      id: "open",
      say: "Opening it is not an answer, so it stays right there while the question is open.",
      caption: "Reading does not dismiss it",
      ready: row(ASKS),
      highlight: [row(ASKS), ANSWER],
      steps: [{ atMs: 500, action: "click", target: row(ASKS) }],
      tailMs: 1000,
    },
    {
      id: "answer",
      say: "Once you answer, it returns to Hidden on its own. Go back to a lead, and only the count is left.",
      caption: "Answered, and hidden again",
      ready: ANSWER,
      highlight: [ANSWER, HIDDEN],
      steps: [
        { atMs: 600, action: "click", target: ANSWER },
        { atMs: 4300, action: "click", target: row(OPEN) },
      ],
      tailMs: 1200,
    },
    {
      id: "failure",
      say: "Another hidden observer just failed. It comes back too, and says Failed, so you never mistake it for a question.",
      caption: "A failure says it failed",
      ready: HIDDEN,
      highlight: [row(FAILS)],
      steps: [{ atMs: 200, action: "press", key: "F10" }],
      tailMs: 1500,
    },
  ],
};
