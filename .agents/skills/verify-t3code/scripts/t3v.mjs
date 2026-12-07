#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const USAGE = `t3v.mjs [--run <name>] <command>
  up                         start \`vp run dev\` here, wait for the pairing URL and both ports
  doctor                     read-only: is this worktree's dev server worth driving?
  settings [<key>=<json> ...] print the dev server's settings.json, or merge keys into it
  pair                       mint a fresh pairing URL with \`bin.ts pair\` (after the startup one is used)
  browser open               headless Chromium with its own profile, paired to the dev server
  browser info               print {cdp, origin} as JSON, for a tool that attaches to this browser
  browser goto <path>        load a path on the web origin, such as /settings
  browser shot <name>        screenshot to proof/<name>.png
  browser aria <name>        ARIA snapshot to proof/<name>.aria.txt
  browser text               print the page's visible text
  browser click (--role <role> (--name <name> | --name-prefix <text>) | --text <text> | --at <x>,<y>) [--in <text>] [--nth <n>] [--button right] [--modifiers Control,Shift]
  browser drag (--role <role> (--name <name> | --name-prefix <text>) | --text <text> | --at <x>,<y>) [--in <text>] [--nth <n>]
             (--to <x>,<y> | --to-role <role> (--to-name <name> | --to-name-prefix <text>) | --to-text <text>)
  browser hover (--role <role> (--name <name> | --name-prefix <text>) | --text <text>) [--in <text>] [--nth <n>]
  browser fill --role <role> --name <name> --value <text>
  browser type <text>        type into whatever has focus
  browser scroll <dy> [--at <x>,<y>]  mouse wheel, down when dy is positive
  browser press <key>        Enter, Escape, Tab, Control+Enter, ...
  browser wait (--text <text> | --gone <text> | --role <role> (--name <name> | --name-prefix <text>)) [--timeout <ms>]
  browser close
  outcome sql <select>             read-only: one query against statev2.sqlite
  down                       stop the browser and dev server this checkout's \`up\` started, by their PIDs
Options: --run <name> picks <main checkout>/.pstack/runs/<name>/ (default T3V_RUN, else verify-t3code).`;

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  argv.splice(i, 2);
  return value;
};

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
const worktree = git("rev-parse", "--show-toplevel");
const mainCheckout = NodePath.dirname(
  git("rev-parse", "--path-format=absolute", "--git-common-dir"),
);
const runName = flag("run") ?? process.env.T3V_RUN ?? "verify-t3code";
const runDir = NodePath.join(mainCheckout, ".pstack", "runs", runName);
// Two checkouts can share a folder name, so the key carries a hash of the full path.
const checkoutKey = `${NodePath.basename(worktree)}-${NodeCrypto.createHash("sha256").update(worktree).digest("hex").slice(0, 8)}`;
const scratch = NodePath.join(runDir, "scratch", "t3v", checkoutKey);
const proof = NodePath.join(runDir, "proof");
const stateDir = NodePath.join(worktree, ".t3", "userdata");
const files = {
  devLog: NodePath.join(scratch, "dev.log"),
  devPgid: NodePath.join(scratch, "dev.pgid"),
  pairingUrl: NodePath.join(scratch, "pairing-url"),
  browser: NodePath.join(scratch, "browser.json"),
  profile: NodePath.join(scratch, "browser-profile"),
  runtime: NodePath.join(stateDir, "server-runtime.json"),
};
const LIVE_STATE_DIRS = [
  NodePath.join(NodeOS.homedir(), ".t3", "userdata"),
  NodePath.join(NodeOS.homedir(), "lim-v2", "service", "t3code", "prod", "data"),
];

const fail = (message) => {
  console.error(`t3v: ${message}`);
  process.exit(1);
};
const readJson = (file) =>
  NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : null;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// The group's members that still run. A zombie only waits for its parent to reap it, and signal 0
// still reaches it, so it does not count.
const groupMembers = (pgid) =>
  NodeFS.readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .filter((pid) => {
      try {
        const [state, , pgrp] = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8")
          .split(") ")[1]
          .split(" ");
        return pgrp === String(pgid) && state !== "Z";
      } catch {
        return false;
      }
    });
const groupAlive = (pgid) => groupMembers(pgid).length > 0;
const cwdOf = (pid) => {
  try {
    return NodeFS.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
};
// The group's leader, or while it is gone, any process left in the group.
const groupCwd = (pgid) => cwdOf(pgid) ?? groupMembers(pgid).map(cwdOf).find(Boolean) ?? null;
const insideCheckout = (dir) => dir === worktree || dir?.startsWith(`${worktree}/`);
const savedDevPgid = () =>
  NodeFS.existsSync(files.devPgid) ? Number(NodeFS.readFileSync(files.devPgid, "utf8")) : null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const httpStatus = async (url) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return response.status;
  } catch {
    return null;
  }
};
const listeners = () => NodeChildProcess.execFileSync("ss", ["-H", "-ltnp"], { encoding: "utf8" });
const portOwner = (port) => {
  const line = listeners()
    .split("\n")
    .find((l) => new RegExp(`:${port}\\s`).test(l));
  return line ? Number(/pid=(\d+)/.exec(line)?.[1]) : null;
};
const runtime = () => readJson(files.runtime);
const webOrigin = () => {
  const devUrl = runtime()?.devUrl;
  if (!devUrl) fail(`no devUrl in ${files.runtime}; run \`t3v.mjs up\` first`);
  return new URL(devUrl).origin;
};

async function up() {
  const previous = runtime();
  if (previous && alive(previous.pid)) {
    fail(
      `a dev server (pid ${previous.pid}) already runs on ${stateDir}; drive it or stop it first`,
    );
  }
  const pgid = savedDevPgid();
  if (pgid && groupAlive(pgid))
    fail(`process group ${pgid} from an earlier \`up\` still runs; run \`down\` first`);
  for (const name of ["VITE_HTTP_URL", "VITE_WS_URL"]) {
    if (process.env[name]) fail(`${name} is set; unset it, dev is single-origin`);
  }
  NodeFS.mkdirSync(scratch, { recursive: true });
  const log = NodeFS.openSync(files.devLog, "w", 0o600);
  const child = NodeChildProcess.spawn("vp", ["run", "dev"], {
    cwd: worktree,
    env: { ...process.env, T3CODE_HOME: NodePath.join(worktree, ".t3") },
    detached: true,
    stdio: ["ignore", log, log],
  });
  NodeFS.writeFileSync(files.devPgid, String(child.pid));
  child.unref();
  console.log(`dev server pid ${child.pid} (process group), log ${files.devLog}`);

  const deadline = Date.now() + 180_000;
  let pairingUrl;
  while (!pairingUrl) {
    if (Date.now() > deadline) fail(`no pairing URL after 180s; read ${files.devLog}`);
    if (!alive(child.pid)) fail(`dev server exited; read ${files.devLog}`);
    pairingUrl = /pairingUrl: (\S+)/.exec(NodeFS.readFileSync(files.devLog, "utf8"))?.[1];
    await sleep(1000);
  }
  NodeFS.writeFileSync(files.pairingUrl, pairingUrl, { mode: 0o600 });
  const runner = /\[dev-runner\] mode=\S+ .*/.exec(NodeFS.readFileSync(files.devLog, "utf8"))?.[0];
  console.log(runner);
  const { port } = runtime();
  const origin = webOrigin();
  // The server prints its pairing URL before Vite listens, so both ports are polled to the deadline.
  const pending = new Map([
    [`server port ${port}`, `http://127.0.0.1:${port}/.well-known/t3/environment`],
    [`web origin ${origin}`, `${origin}/`],
  ]);
  while (pending.size > 0) {
    for (const [what, url] of pending) {
      if ((await httpStatus(url)) === 200) pending.delete(what);
    }
    if (pending.size === 0) break;
    if (Date.now() > deadline)
      fail(
        `${[...pending.keys()].join(" and ")} did not answer 200 by the startup deadline; read ${files.devLog}`,
      );
    if (!alive(child.pid)) fail(`dev server exited; read ${files.devLog}`);
    await sleep(1000);
  }
  console.log(`ready: server ${port}, web ${origin}, pairing URL in ${files.pairingUrl}`);
}

async function doctor() {
  const problems = [];
  const ok = (message) => console.log(`ok   ${message}`);
  const bad = (message) => {
    problems.push(message);
    console.log(`FAIL ${message}`);
  };
  const check = (pass, good, failure) => (pass ? ok(good) : bad(failure));
  const info = runtime();
  if (!info) {
    bad(`no ${files.runtime}: no dev server has started on this worktree's .t3`);
    process.exit(1);
  }
  check(alive(info.pid), `server pid ${info.pid} is alive`, `server pid ${info.pid} is gone`);
  const owner = portOwner(info.port);
  check(
    owner === info.pid,
    `port ${info.port} is owned by pid ${info.pid}`,
    `port ${info.port} is owned by ${owner ?? "nobody"}, not pid ${info.pid}`,
  );
  try {
    const cwd = NodeFS.readlinkSync(`/proc/${info.pid}/cwd`);
    check(
      cwd.startsWith(worktree),
      `server cwd ${cwd}`,
      `server cwd ${cwd} is outside ${worktree}`,
    );
    const open = NodeFS.readdirSync(`/proc/${info.pid}/fd`)
      .map((fd) => {
        try {
          return NodeFS.readlinkSync(`/proc/${info.pid}/fd/${fd}`);
        } catch {
          return "";
        }
      })
      .filter((target) => target.endsWith(".sqlite"));
    // T3 makes its worktrees under the prod data dir, so the worktree's own state sits there too.
    const live = open.filter(
      (target) =>
        !target.startsWith(`${worktree}/`) && LIVE_STATE_DIRS.some((dir) => target.startsWith(dir)),
    );
    if (live.length > 0) bad(`server has the live install open: ${live.join(", ")}`);
    else if (open.some((target) => target === NodePath.join(stateDir, "statev2.sqlite")))
      ok(`state is ${stateDir}`);
    else
      bad(
        `server has no ${NodePath.join(stateDir, "statev2.sqlite")} open (${open.join(", ") || "none"})`,
      );
  } catch (error) {
    bad(`cannot read /proc/${info.pid}: ${error.message}`);
  }
  const envStatus = await httpStatus(`http://127.0.0.1:${info.port}/.well-known/t3/environment`);
  check(
    envStatus === 200,
    `server answers on ${info.port}`,
    `server on ${info.port} answered ${envStatus}`,
  );
  const origin = webOrigin();
  const webStatus = await httpStatus(`${origin}/`);
  check(webStatus === 200, `web answers on ${origin}`, `web on ${origin} answered ${webStatus}`);
  console.log(
    `info server ${info.serverVersion}, worktree HEAD ${git("rev-parse", "--short", "HEAD")}`,
  );
  const browser = readJson(files.browser);
  if (browser && alive(browser.pid)) {
    const session = await withPage((page) =>
      page.evaluate(() => fetch("/api/auth/session").then((r) => r.json())),
    );
    check(
      session.authenticated,
      "the t3v browser is paired",
      "the t3v browser is not paired; run `t3v.mjs pair`, then `browser open`",
    );
  } else {
    check(
      NodeFS.existsSync(files.pairingUrl),
      `pairing URL saved in ${files.pairingUrl} (unused until \`browser open\`)`,
      "no pairing URL saved; run `t3v.mjs pair`",
    );
  }
  if (problems.length > 0) process.exit(1);
}

function settings() {
  const file = NodePath.join(stateDir, "settings.json");
  const current = readJson(file) ?? {};
  for (const assignment of argv) {
    const at = assignment.indexOf("=");
    if (at < 1) fail(`expected <key>=<json>, got ${assignment}`);
    current[assignment.slice(0, at)] = JSON.parse(assignment.slice(at + 1));
  }
  if (argv.length > 0) {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    NodeFS.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
  }
  console.log(`${file}\n${JSON.stringify(current, null, 2)}`);
}

function pair() {
  const out = NodeChildProcess.execFileSync(
    process.execPath,
    ["apps/server/src/bin.ts", "pair", "--base-dir", NodePath.join(worktree, ".t3")],
    { cwd: worktree, encoding: "utf8" },
  );
  const url = /https?:\/\/\S+#token=\S+/.exec(out)?.[0];
  if (!url) fail(`bin.ts pair printed no pairing URL:\n${out}`);
  NodeFS.mkdirSync(scratch, { recursive: true });
  NodeFS.writeFileSync(files.pairingUrl, url, { mode: 0o600 });
  console.log(`fresh pairing URL in ${files.pairingUrl}`);
}

const playwright = () =>
  NodeModule.createRequire(NodePath.join(worktree, "apps", "web", "package.json"))("playwright");

async function withPage(action) {
  const state = readJson(files.browser);
  if (!state || !alive(state.pid)) fail("no t3v browser; run `t3v.mjs browser open`");
  const browser = await playwright().chromium.connectOverCDP(state.cdp);
  const page = browser.contexts()[0].pages()[0];
  try {
    return await action(page);
  } finally {
    // Dropping the CDP connection leaves the browser and its page running for the next command.
    await browser.close().catch(() => {});
  }
}

const locate = (page) => {
  const role = flag("role");
  const name = flag("name");
  const prefix = flag("name-prefix");
  const text = flag("text");
  const within = flag("in");
  const nth = Number(flag("nth") ?? 0);
  const target = role
    ? page.getByRole(
        role,
        prefix ? { name: new RegExp(`^${RegExp.escape(prefix)}`) } : { name, exact: true },
      )
    : text
      ? page.getByText(text, { exact: true }).filter({ visible: true })
      : fail("give --role and --name, or --text");
  return (within ? innermostContaining(page, within, target).locator(target) : target).nth(nth);
};

const innermostContaining = (page, text, target) =>
  page.locator("*").filter({ hasText: text }).filter({ has: target }).last();

async function browserServe() {
  const context = await playwright().chromium.launchPersistentContext(files.profile, {
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: ["--remote-debugging-port=0"],
    handleSIGTERM: false,
  });
  process.on("SIGTERM", () => context.close().finally(() => process.exit(0)));
  setInterval(() => {}, 1 << 30);
}

async function browserOpen() {
  const existing = readJson(files.browser);
  if (existing && alive(existing.pid)) fail(`t3v browser already runs (pid ${existing.pid})`);
  if (!NodeFS.existsSync(files.pairingUrl))
    fail("no pairing URL; run `t3v.mjs up` or `t3v.mjs pair`");
  NodeFS.rmSync(NodePath.join(files.profile, "DevToolsActivePort"), { force: true });
  const child = NodeChildProcess.spawn(
    process.execPath,
    [process.argv[1], "--run", runName, "__serve"],
    {
      cwd: worktree,
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
  const portFile = NodePath.join(files.profile, "DevToolsActivePort");
  for (let i = 0; i < 60 && !NodeFS.existsSync(portFile); i++) await sleep(500);
  if (!NodeFS.existsSync(portFile)) fail("Chromium did not start");
  const cdp = `http://127.0.0.1:${NodeFS.readFileSync(portFile, "utf8").split("\n")[0]}`;
  NodeFS.writeFileSync(files.browser, JSON.stringify({ pid: child.pid, cdp }));
  const pairingUrl = NodeFS.readFileSync(files.pairingUrl, "utf8").trim();
  await withPage(async (page) => {
    await page.goto(pairingUrl);
    const threads = page.getByRole("navigation", { name: "Threads" });
    const welcomeStart = page.getByRole("button", { name: /^Start( without an agent)?$/ });
    await threads.or(welcomeStart).first().waitFor({ timeout: 60_000 });
    if (!(await threads.isVisible())) {
      await welcomeStart.and(page.locator(":enabled")).first().click();
      await threads.waitFor({ timeout: 60_000 });
    }
  });
  NodeFS.rmSync(files.pairingUrl);
  console.log(`browser pid ${child.pid}, paired, on ${webOrigin()}`);
}

async function browser(sub) {
  const timeout = Number(flag("timeout") ?? 15_000);
  switch (sub) {
    case "open":
      return browserOpen();
    case "info": {
      const state = readJson(files.browser);
      if (!state || !alive(state.pid)) fail("no t3v browser; run `t3v.mjs browser open`");
      return console.log(JSON.stringify({ cdp: state.cdp, origin: webOrigin() }));
    }
    case "close": {
      const state = readJson(files.browser);
      if (state && alive(state.pid)) process.kill(state.pid, "SIGTERM");
      NodeFS.rmSync(files.browser, { force: true });
      return console.log("browser closed");
    }
    case "goto":
      return withPage(async (page) => {
        await page.goto(new URL(argv[0] ?? "/", webOrigin()).href);
        console.log(page.url());
      });
    case "shot":
      return withPage(async (page) => {
        const file = NodePath.join(proof, `${argv[0] ?? "shot"}.png`);
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        await page.screenshot({ path: file });
        console.log(file);
      });
    case "aria":
      return withPage(async (page) => {
        const file = NodePath.join(proof, `${argv[0] ?? "page"}.aria.txt`);
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        NodeFS.writeFileSync(file, await page.locator("body").ariaSnapshot());
        console.log(file);
      });
    case "text":
      return withPage(async (page) => console.log(await page.locator("body").innerText()));
    case "click": {
      const at = flag("at");
      const button = flag("button") ?? "left";
      const modifiers = flag("modifiers")?.split(",") ?? [];
      return withPage(async (page) => {
        if (at) {
          const [x, y] = at.split(",").map(Number);
          for (const key of modifiers) await page.keyboard.down(key);
          await page.mouse.click(x, y, { button });
          for (const key of modifiers.toReversed()) await page.keyboard.up(key);
        } else await locate(page).click({ timeout, button, modifiers });
        await page.waitForTimeout(300);
        console.log(`clicked; now ${page.url()}`);
      });
    }
    case "drag": {
      const at = flag("at");
      const to = flag("to");
      const toRole = flag("to-role");
      const toName = flag("to-name");
      const toPrefix = flag("to-name-prefix");
      const toText = flag("to-text");
      if (!to && !toRole && !toText) fail("give --to <x>,<y>, --to-role, or --to-text");
      return withPage(async (page) => {
        const center = async (locator, what) => {
          const box = await locator.boundingBox({ timeout });
          const view = page.viewportSize();
          if (!box) fail(`the drag ${what} is not visible`);
          const point = [box.x + box.width / 2, box.y + box.height / 2];
          if (view && (point[1] < 0 || point[1] > view.height))
            fail(`the drag ${what} is off screen; filter or collapse the list so both ends show`);
          return point;
        };
        const source = at ? null : locate(page);
        await source?.scrollIntoViewIfNeeded({ timeout });
        const dropAt = to
          ? to.split(",").map(Number)
          : await center(
              toRole
                ? page
                    .getByRole(
                      toRole,
                      toPrefix
                        ? { name: new RegExp(`^${RegExp.escape(toPrefix)}`) }
                        : { name: toName, exact: true },
                    )
                    .first()
                : page.getByText(toText, { exact: true }).filter({ visible: true }).first(),
              "target",
            );
        let from;
        if (at) from = at.split(",").map(Number);
        else from = await center(source, "source");
        const [toX, toY] = dropAt.map(Math.round);
        await page.mouse.move(from[0], from[1]);
        await page.mouse.down();
        // Sortable lists start a drag only after the pointer travels a few pixels.
        await page.mouse.move(from[0], from[1] + 8, { steps: 4 });
        await page.mouse.move(toX, toY, { steps: 20 });
        await page.waitForTimeout(200);
        await page.mouse.up();
        await page.waitForTimeout(300);
        console.log(`dragged from ${from.map(Math.round).join(",")} to ${toX},${toY}`);
      });
    }
    case "hover":
      return withPage(async (page) => {
        await locate(page).hover({ timeout });
        await page.waitForTimeout(300);
        console.log("hovered");
      });
    case "fill": {
      const value = flag("value");
      return withPage(async (page) => {
        await locate(page).fill(value ?? "", { timeout });
        console.log("filled");
      });
    }
    case "type":
      return withPage(async (page) => {
        await page.keyboard.type(argv.join(" "));
        console.log("typed");
      });
    case "scroll": {
      const at = flag("at");
      return withPage(async (page) => {
        if (at) await page.mouse.move(...at.split(",").map(Number));
        await page.mouse.wheel(0, Number(argv[0] ?? 400));
        await page.waitForTimeout(300);
        console.log("scrolled");
      });
    }
    case "press":
      return withPage(async (page) => {
        await page.keyboard.press(argv[0]);
        await page.waitForTimeout(300);
        console.log(`pressed ${argv[0]}`);
      });
    case "wait": {
      const text = flag("text");
      const gone = flag("gone");
      return withPage(async (page) => {
        if (gone) {
          // A live run reads "Working for 12s", so the text also counts with more words after it.
          const escaped = gone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          await page
            .getByText(new RegExp(`^${escaped}(\\s|$)`))
            .first()
            .waitFor({ state: "detached", timeout });
          return console.log(`no "${gone}" on the page`);
        }
        const target = text ? page.getByText(text).filter({ visible: true }).first() : locate(page);
        await target.waitFor({ timeout });
        console.log("found");
      });
    }
    default:
      fail(`unknown browser command ${sub}\n${USAGE}`);
  }
}

function outcome(sub) {
  if (sub === "sql") {
    const sql = argv.join(" ");
    if (!/^\s*(select|pragma|with)\b/i.test(sql))
      fail("outcome sql runs SELECT, WITH or PRAGMA only");
    const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
      readOnly: true,
    });
    console.log(JSON.stringify(db.prepare(sql).all(), null, 2));
    db.close();
    return;
  }
  fail(`unknown outcome command ${sub}\n${USAGE}`);
}

async function down() {
  const state = readJson(files.browser);
  if (state && alive(state.pid) && insideCheckout(cwdOf(state.pid))) {
    process.kill(state.pid, "SIGTERM");
    console.log(`stopped browser pid ${state.pid}`);
  } else if (state && alive(state.pid))
    console.log(
      `left browser pid ${state.pid} alone: its cwd ${cwdOf(state.pid)} is not ${worktree}`,
    );
  NodeFS.rmSync(files.browser, { force: true });
  const info = runtime();
  const ports = [info?.port, info?.devUrl && Number(new URL(info.devUrl).port)].filter(Boolean);
  const pgid = savedDevPgid();
  if (!pgid || !groupAlive(pgid)) console.log("no dev server started by t3v is running");
  else if (!insideCheckout(groupCwd(pgid)))
    return fail(
      `refused to stop process group ${pgid}: its cwd is ${groupCwd(pgid) ?? "unreadable"}, not ${worktree}`,
    );
  else {
    process.kill(-pgid, "SIGTERM");
    for (let i = 0; i < 20 && groupAlive(pgid); i++) await sleep(500);
    if (groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    for (let i = 0; i < 10 && groupAlive(pgid); i++) await sleep(500);
    if (groupAlive(pgid)) fail(`process group ${pgid} survived SIGKILL`);
    console.log(`stopped dev server process group ${pgid}`);
  }
  NodeFS.rmSync(files.devPgid, { force: true });
  NodeFS.rmSync(files.pairingUrl, { force: true });
  const held = ports.flatMap((port) => {
    const owner = portOwner(port);
    return owner ? [`${port} (pid ${owner}, cwd ${cwdOf(owner)})`] : [];
  });
  if (held.length > 0)
    fail(`still listening, not started by this checkout's \`up\`: ${held.join(", ")}`);
  if (ports.length > 0) console.log(`nothing listens on ${ports.join(" or ")}`);
  console.log(`proof kept in ${proof}`);
}

const command = argv.shift();
const sub = command === "browser" || command === "outcome" ? argv.shift() : undefined;
switch (command) {
  case "up":
    await up();
    break;
  case "doctor":
    await doctor();
    break;
  case "settings":
    settings();
    break;
  case "pair":
    pair();
    break;
  case "browser":
    await browser(sub);
    break;
  case "outcome":
    outcome(sub);
    break;
  case "down":
    await down();
    break;
  case "__serve":
    await browserServe();
    break;
  default:
    console.log(USAGE);
    process.exit(command ? 1 : 0);
}
