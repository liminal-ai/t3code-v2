import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const PROJECT = "web-app";
const PROMPT = "Fix the flaky login test";
// Long enough to read the setup step, short enough to wait for.
const START_MS = 3600;

const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;

const WORKSPACE = 'role=combobox[name="Workspace"]';
const BOAT_OPTION = "role=option[name=/^Boat/]";
const TEMPLATE = "role=button[name=/^Boat template: /]";
const DEFAULT_TEMPLATE = "role=menuitemradio[name=/^Node/]";
const BROWSER_TEMPLATE = "role=menuitemradio[name=/^Browser/]";
const SEND = 'role=button[name="Submit message"]';
const SETUP_STEP = "text=/Starting the Boat box/";
const RUNNING = 'role=button[name="Boat: Running"]';
const SET_TIME = 'role=button[name="Set 2h left"]';
const RETURN = 'role=button[name="Return results"]';
const FINISH = 'role=button[name="Finish & stop"]';
const STOPPED = 'role=button[name="Boat: Stopped"]';
const WAKE = 'role=button[name="Wake box"]';
const ACTIONS = "role=button[name=/^Thread actions for /]";
const ARCHIVE = 'role=menuitem[name="Archive thread"]';
const DIALOG = "role=dialog[name=/has a Boat box/]";

/**
 * Both sides start on the same empty draft. The head's dev server runs over the `lim-boat` stand-in,
 * so `up` and `demo.mjs record` need the same FAKE_LIM_BOAT_DIR (features/boat.md). The project has
 * no origin, which a real `lim-boat` refuses, so a wrong setup cannot rent a box.
 */
export async function seed({ page, t3v, checkout }) {
  const cli = (...args) =>
    execFile(process.execPath, ["apps/server/src/bin.ts", ...args, "--base-dir", ".t3"], {
      cwd: checkout,
    });
  const hasBoat = NodeFS.existsSync(NodePath.join(checkout, "apps/server/testkit/fakeLimBoat.mjs"));
  if (hasBoat) resetStandIn();

  const projects = NodePath.join(checkout, ".t3", "demo-projects");
  const folder = NodePath.join(projects, PROJECT);
  const owned = [NodePath.join(checkout, "apps", "server"), folder];
  const present = JSON.parse(
    await t3v(
      "outcome",
      "sql",
      `select workspace_root from projection_projects where deleted_at is null and workspace_root in (${owned.map(sqlString).join(", ")})`,
    ),
  );
  for (const project of present) await cli("project", "remove", project.workspace_root, "--force");
  await makeRepository(folder);
  await cli("project", "add", folder, "--title", PROJECT);

  await page.evaluate(() => {
    localStorage.setItem("chat_thread_sidebar_width", "256");
    localStorage.setItem("t3code:sidebar:mode", JSON.stringify("inbox"));
  });
  await page.goto(new URL("/", page.url()).href);
  await page.getByRole("navigation", { name: "Threads" }).waitFor();
  // The list re-renders while the first snapshots land, which closes an open menu.
  await page.waitForTimeout(1400);
  await page.getByRole("button", { name: "New thread", exact: true }).first().click();
  const choice = page.getByRole("option", { name: new RegExp(`^${PROJECT} `) });
  await choice.click({ timeout: 3000 }).catch(() => {});
  await page.waitForURL(/\/draft\//);

  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  if ((await details.getAttribute("aria-pressed")) !== "true") await details.click();
  await chooseReplay(page);
  await page.getByRole("textbox", { name: /^Message / }).click();
  await page.keyboard.type(PROMPT);
  await page.locator(WORKSPACE).waitFor();
  if (hasBoat) await visitBoatMenus(page);
}

function resetStandIn() {
  const dir = process.env.FAKE_LIM_BOAT_DIR;
  if (!dir) {
    throw new Error(
      "set FAKE_LIM_BOAT_DIR to the folder the dev server's lim-boat stand-in uses, as features/boat.md says",
    );
  }
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dir, "control.json"),
    `${JSON.stringify({ delayMs: START_MS })}\n`,
  );
  for (const name of ["boxes.json", "calls.jsonl"]) {
    NodeFS.rmSync(NodePath.join(dir, name), { force: true });
  }
}

async function makeRepository(folder) {
  NodeFS.rmSync(folder, { recursive: true, force: true });
  NodeFS.mkdirSync(folder, { recursive: true });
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

/** Picks the free Replay provider, whose turns end within a moment. */
async function chooseReplay(page) {
  const picker = page.locator("button:has([data-chat-provider-model-picker-label])").first();
  if (/Multi turn/.test((await picker.textContent()) ?? "")) return;
  await picker.click();
  await page.getByRole("button", { name: "Replay (dev)", exact: true }).click();
  await page.getByRole("option", { name: /^Multi turn / }).click();
  await page.keyboard.press("Escape");
}

/** The first look asks `lim-boat` and compiles the menus, so it stays out of the video. */
async function visitBoatMenus(page) {
  await page.locator(WORKSPACE).click();
  await page
    .locator(BOAT_OPTION)
    .and(page.locator(":not([aria-disabled=true])"))
    .waitFor({ timeout: 15_000 })
    .catch(() => {
      throw new Error(
        "the workspace menu offers no Boat; start the dev server over the stand-in, as features/boat.md says",
      );
    });
  await page.getByText("New worktree, commands on a VM").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(BOAT_OPTION).waitFor({ state: "hidden" });
}

export default {
  before: [
    {
      id: "workspaces",
      say: "Before, a new thread did all its work on this computer. Every install, build and test ran right here.",
      caption: "Everything ran on this computer",
      ready: WORKSPACE,
      highlight: [WORKSPACE, 'role=option[name="New worktree"]'],
      steps: [{ atMs: 1800, action: "click", target: WORKSPACE }],
      tailMs: 1000,
    },
  ],
  after: [
    {
      id: "offer",
      say: "Now you can pick Boat for a new thread. The heavy work runs on a cloud machine, called a box, and your thread stays here with you.",
      caption: "Pick Boat for heavy work",
      ready: WORKSPACE,
      highlight: [WORKSPACE, BOAT_OPTION],
      steps: [
        { atMs: 500, action: "click", target: WORKSPACE },
        { atMs: 5000, action: "click", target: BOAT_OPTION },
      ],
      tailMs: 900,
    },
    {
      id: "template",
      say: "Choose the template that fits the job. Each one says what comes ready to use, and how big the machine is.",
      caption: "Choose what comes ready",
      ready: TEMPLATE,
      highlight: [TEMPLATE, DEFAULT_TEMPLATE, BROWSER_TEMPLATE],
      steps: [
        { atMs: 900, action: "click", target: TEMPLATE },
        { atMs: 5400, action: "click", target: BROWSER_TEMPLATE },
      ],
      tailMs: 900,
    },
    {
      id: "launch",
      say: "Then send your task as usual. The box starts first, and you can watch it get ready.",
      caption: "Watch the box get ready",
      ready: SEND,
      highlight: [SEND, SETUP_STEP],
      steps: [{ atMs: 300, action: "click", target: SEND }],
      tailMs: 900,
    },
    {
      id: "running",
      say: "Check on the box any time in the thread's details. Set how long it stays on, bring its files back, or stop it.",
      caption: "Check the box any time",
      ready: RUNNING,
      highlight: [RUNNING, SET_TIME, RETURN, FINISH],
      steps: [
        { atMs: 1200, action: "click", target: RUNNING },
        { atMs: 3000, action: "hover", target: SET_TIME },
        { atMs: 4300, action: "hover", target: RETURN },
        { atMs: 5400, action: "hover", target: FINISH },
      ],
      tailMs: 900,
    },
    {
      id: "finish",
      say: "When you're done, choose Finish and stop. Your files come back, the box turns off, and you can wake it later.",
      caption: "Stop it when you're done",
      ready: FINISH,
      highlight: [FINISH, STOPPED, WAKE],
      steps: [
        { atMs: 1300, action: "click", target: FINISH },
        { atMs: 5200, action: "hover", target: WAKE },
      ],
      tailMs: 1000,
    },
    {
      id: "archive",
      say: "Archive the thread, and it reminds you about the box first. Archiving never deletes the box, so no work is lost by surprise.",
      caption: "Archive without losing work",
      ready: WAKE,
      highlight: [DIALOG],
      steps: [
        { atMs: 200, action: "press", key: "Escape" },
        { atMs: 700, action: "click", target: ACTIONS },
        { atMs: 1700, action: "click", target: ARCHIVE },
      ],
      tailMs: 1800,
      key: true,
    },
  ],
};
