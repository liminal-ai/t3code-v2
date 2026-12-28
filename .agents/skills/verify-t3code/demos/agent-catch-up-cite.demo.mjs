import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const AGENT = "Shipping lead";
const OTHER = "Storefront lead";
const PROVIDER = "demoScript";
const MODEL = "demo-model";
const DRAFT = "Nice work on the labels.";
const DOUBTED = "offline address lookup, the label fix and the refund limit";
const QUESTION = "Didn't we settle all three of these?";

/** What the made-up agent says, by words in the message it answers. */
const REPLIES = [
  {
    to: "Where are we",
    text: "The label printing fix is live. It printed 128 labels last night, and none failed. Address lookup could work offline one day, but that is only an idea.",
  },
  {
    to: "carry on",
    text: "Will do. Refunds stay capped at 50 dollars. Nothing is waiting for you.",
  },
  {
    to: QUESTION,
    text: "Yes. The label fix is live, you set the refund limit this morning, and offline lookup was only an idea. Nothing is waiting for you.",
  },
];

/** Made-up catch-ups: the first asks for three decisions that nobody needs, the second for none. */
const CATCH_UPS = [
  {
    glance: {
      goal: "Keep Northwind's shipping work moving.",
      progress: "The label printing fix went live. 128 labels printed, and none failed.",
      now: "Idle.",
      next: "Checks tonight's label run.",
      needsYou: `Earlier questions remain about ${DOUBTED}.`,
    },
    decisions: [
      {
        subject: "Offline address lookup",
        question: "Should address lookup work without a connection?",
        whyItMatters: "The agent raised it this morning, and nobody answered.",
        options: ["Build it next", "Leave it for later"],
        recommendation: "Leave it for later.",
        consequence: null,
        sourceMessageIds: [],
      },
    ],
    fyis: [],
  },
  {
    glance: {
      goal: "Keep Northwind's shipping work moving.",
      progress: "The label printing fix is live, and refunds stay capped at 50 dollars.",
      now: "Idle.",
      next: "Checks tonight's label run.",
      needsYou: null,
    },
    decisions: [],
    fyis: [],
  },
];

// Parked here, the cursor is in the chat pane, clear of the sidebar and the composer.
const PARK = { x: 900, y: 420 };

const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
const row = (title) => `role=button[name=/^${title},/]`;
const inspect = (title) => `role=button[name="Inspect re-entry for ${title}"]`;
const COMPOSER_BOX = '[data-workspace-area="composer"]';
const COMPOSER = `${COMPOSER_BOX} [contenteditable="true"]`;
const WAITING = "text=Waiting for you:";
const REPLY = 'role=button[name="Reply in thread"]';
const KEEP_OPEN = 'role=button[name="Keep open to cite"]';
const PANEL = '[data-testid="agent-reentry-panel"]';
const CITE = 'role=button[name="Cite selection in composer"]';
const COMMENT = '[data-testid="catch-up-comment"]';
const SHOW_NEWER = `${PANEL} >> role=button[name=/^Show newer/]`;
const OPEN_DRAFT = 'role=button[name="Open draft"]';
const WRITE = "role=button[name=/^(Generate|Refresh)$/]";

export async function seed({ page, t3v, checkout }) {
  for (const other of page.context().pages()) if (other !== page) await other.close();
  const demo = NodePath.join(checkout, ".t3", "demo-catch-up");
  const cli = async (...args) =>
    (
      await execFile(process.execPath, ["apps/server/src/bin.ts", ...args, "--base-dir", ".t3"], {
        cwd: checkout,
        maxBuffer: 1 << 22,
      })
    ).stdout;
  const query = async (sql) => JSON.parse(await t3v("outcome", "sql", sql));
  const threadId = async (title) =>
    (
      await query(
        `select thread_id from orchestration_v2_projection_threads where deleted_at is null and title = ${sqlString(title)}`,
      )
    )[0].thread_id;
  const folder = (name) => NodePath.join(demo, name);
  const script = NodePath.join(demo, "script.json");
  const nextIs = (catchUp) =>
    NodeFS.writeFileSync(
      script,
      JSON.stringify({ model: { id: MODEL, name: "Demo model" }, replies: REPLIES, catchUp }),
    );

  const owned = [NodePath.join(checkout, "apps", "server"), folder("northwind"), folder("studio")];
  const present = await query(
    `select workspace_root from projection_projects where deleted_at is null and workspace_root in (${owned.map(sqlString).join(", ")})`,
  );
  for (const project of present) await cli("project", "remove", project.workspace_root, "--force");
  NodeFS.rmSync(demo, { recursive: true, force: true });
  for (const name of ["northwind", "studio"]) {
    NodeFS.mkdirSync(folder(name), { recursive: true });
    await execFile("git", ["init", "-q", "-b", "main"], { cwd: folder(name) });
    await cli("project", "add", folder(name), "--title", name);
  }

  nextIs(CATCH_UPS[0]);
  const settings = JSON.parse((await t3v("settings")).replace(/^.*\n/u, ""));
  await t3v(
    "settings",
    `providerInstances=${JSON.stringify({
      ...settings.providerInstances,
      [PROVIDER]: {
        driver: "acpRegistry",
        displayName: "Demo",
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [
            NodeURL.fileURLToPath(new URL("./scripted-agent.mjs", import.meta.url)),
            script,
          ],
        },
      },
    })}`,
  );

  const start = (project, title, message, provider, model) =>
    cli(
      "thread",
      "start",
      folder(project),
      message,
      "--title",
      title,
      "--provider",
      provider,
      "--model",
      model,
      "--wait",
    );
  await start("studio", OTHER, "Review the next task.", "devReplay", "multi-turn");
  // T3 Code first has to ask the new agent for its models.
  for (let attempt = 1; ; attempt++) {
    try {
      await start("northwind", AGENT, "Good morning. Where are we with shipping?", PROVIDER, MODEL);
      break;
    } catch (error) {
      if (attempt > 10 || !String(error.stderr).includes("is not advertised")) throw error;
      await page.waitForTimeout(2000);
    }
  }
  const agentId = await threadId(AGENT);

  await page.evaluate(() => {
    localStorage.setItem("t3code:sidebar:agents-width", "240");
    localStorage.setItem("t3code:sidebar:mode", JSON.stringify("inbox"));
    localStorage.removeItem("t3code:sidebar:agent-order");
  });
  await page.goto(new URL("/", page.url()).href);
  await page.locator(row(AGENT)).waitFor();
  await page.waitForTimeout(1400);
  for (const title of [AGENT, OTHER]) {
    // The list re-renders while the first snapshots land, which closes an open menu.
    for (let attempt = 1; (await page.locator(row(title)).count()) > 0; attempt++) {
      if (attempt > 4) throw new Error(`Pin as agent did not move ${title}`);
      await page.keyboard.press("Escape");
      await page.locator(row(title)).click({ button: "right" });
      await page
        .locator('role=menuitem[name="Pin as agent"]')
        .click({ force: true, timeout: 4000 })
        .catch(() => {});
      await page.waitForTimeout(1200);
    }
  }
  await page.locator('[data-sidebar-mode="agents"]').click();

  // The person's own message, sent as a person sends it, and then a message left unsent.
  await page.locator(row(AGENT)).click();
  await page.locator(COMPOSER).click();
  await page.keyboard.type("Good. Keep refunds capped at 50 dollars, and carry on.");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  for (let wait = 0; wait < 60; wait++) {
    const [run] = await query(
      `select status from orchestration_v2_projection_runs where thread_id = ${sqlString(agentId)} order by ordinal desc limit 1`,
    );
    if (run?.status === "completed") break;
    await page.waitForTimeout(1000);
  }
  await page.locator(COMPOSER).click();
  await page.keyboard.type(DRAFT);
  await page.waitForTimeout(800);
  const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
  const closeDetails = async () => {
    if ((await details.getAttribute("aria-pressed")) === "true") await details.click();
  };
  await closeDetails();
  await page.locator(row(OTHER)).click();
  await page.waitForTimeout(800);
  await closeDetails();

  const openPanel = async (tab) => {
    await tab.locator(row(AGENT)).hover();
    await tab.locator(inspect(AGENT)).click();
    await tab.locator(PANEL).locator(WRITE).waitFor();
  };
  await openPanel(page);
  // A server that just started can refuse, until it has checked the agent.
  for (let attempt = 1; ; attempt++) {
    await page.locator(PANEL).locator(WRITE).click();
    const written = page.locator(PANEL).getByText("Should address lookup work");
    const refused = page.locator(PANEL).getByRole("alert");
    await written.or(refused).first().waitFor({ timeout: 30_000 });
    if ((await written.count()) > 0) break;
    if (attempt > 5) throw new Error(`No catch-up: ${await refused.textContent()}`);
    await page.waitForTimeout(5000);
  }
  await page.keyboard.press("Escape");
  await page.locator(PANEL).waitFor({ state: "hidden" });

  // A second window asks for the newer catch-up, so that it arrives while the first is being read.
  nextIs(CATCH_UPS[1]);
  const elsewhere = await page.context().newPage();
  await elsewhere.goto(page.url());
  await openPanel(elsewhere);
  await page.bringToFront();
  await page.mouse.move(PARK.x, PARK.y);

  installSceneHooks(page, () => elsewhere.locator(PANEL).locator(WRITE).click());
}

/** What the engine's click, hover and press cannot do: select words, type, and update elsewhere. */
function installSceneHooks(page, updateElsewhere) {
  const select = async () => {
    const box = await page.locator(PANEL).evaluate((panel, words) => {
      const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !node.textContent.includes(words)) node = walker.nextNode();
      const range = document.createRange();
      range.setStart(node, node.textContent.indexOf(words));
      range.setEnd(node, node.textContent.indexOf(words) + words.length);
      const lines = [...range.getClientRects()];
      const [first, last] = [lines[0], lines.at(-1)];
      return {
        from: [first.left + 1, first.top + first.height / 2],
        to: [last.right - 1, last.top + last.height / 2],
      };
    }, DOUBTED);
    await page.mouse.move(...box.from, { steps: 15 });
    await page.mouse.down();
    await page.mouse.move(...box.to, { steps: 30 });
    await page.mouse.up();
  };
  const press = page.keyboard.press.bind(page.keyboard);
  const hooks = {
    F7: select,
    F8: () => page.keyboard.type(QUESTION, { delay: 45 }),
    F9: updateElsewhere,
    // Empty lines lift the question clear of the caption, once the note above it was seen. T3 Code trims them when it sends.
    F11: async () => {
      for (let line = 0; line < 4; line++) await press("Shift+Enter");
    },
    F10: () => page.mouse.move(PARK.x, PARK.y, { steps: 20 }),
  };
  page.keyboard.press = (key, options) => (hooks[key] ? hooks[key]() : press(key, options));
}

export default {
  before: [
    {
      id: "doubt",
      say: "An agent's catch-up says three things are waiting for you. You think they are settled, and want to ask.",
      caption: "Is this really waiting?",
      ready: row(AGENT),
      highlight: [WAITING],
      steps: [{ atMs: 200, action: "hover", target: row(AGENT) }],
    },
    {
      id: "copy-by-hand",
      say: "Replying opens your message without any of those words. You have to go back and copy them by hand.",
      caption: "The words stay behind",
      ready: inspect(AGENT),
      highlight: [REPLY, COMPOSER_BOX],
      steps: [
        { atMs: 100, action: "click", target: inspect(AGENT) },
        { atMs: 1600, action: "click", target: REPLY },
      ],
    },
  ],
  after: [
    {
      id: "hold",
      say: "Now the card has a button to keep it open. The details hold the exact words you were reading.",
      caption: "Keep the catch-up open",
      ready: row(AGENT),
      highlight: [KEEP_OPEN, `${PANEL} >> text=Waiting for you`],
      steps: [
        { atMs: 200, action: "hover", target: row(AGENT) },
        { atMs: 2000, action: "click", target: KEEP_OPEN },
      ],
    },
    {
      id: "select",
      say: "Select the words you doubt. A newer catch-up arrives, but nothing you are reading moves, and you choose Cite.",
      caption: "Select it, then Cite",
      ready: PANEL,
      highlight: [CITE, SHOW_NEWER],
      steps: [
        { atMs: 100, action: "press", key: "F7" },
        { atMs: 1900, action: "press", key: "F9" },
        { atMs: 5600, action: "click", target: CITE },
      ],
    },
    {
      id: "ask",
      say: "Write your question and save it. It joins that agent's unsent message, and nothing is sent.",
      caption: "Added, but not sent",
      ready: COMMENT,
      highlight: [COMMENT, OPEN_DRAFT],
      steps: [
        { atMs: 100, action: "press", key: "F8" },
        { atMs: 2600, action: "press", key: "Enter" },
      ],
    },
    {
      id: "draft",
      say: "Open the draft. Your earlier note is still there, and the quote is marked as a model's words, apart from yours.",
      caption: "Your draft, plus the quote",
      ready: OPEN_DRAFT,
      highlight: [COMPOSER_BOX],
      steps: [
        { atMs: 400, action: "click", target: OPEN_DRAFT },
        { atMs: 3700, action: "press", key: "F11" },
      ],
      key: true,
    },
    {
      id: "send",
      say: "Send it when you are ready. The right agent gets it, and can set the record straight.",
      caption: "The right agent answers",
      ready: COMPOSER_BOX,
      steps: [
        { atMs: 1000, action: "press", key: "Enter" },
        { atMs: 1200, action: "press", key: "F10" },
      ],
      tailMs: 4000,
    },
  ],
};
