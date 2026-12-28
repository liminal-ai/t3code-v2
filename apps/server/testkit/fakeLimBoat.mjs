#!/usr/bin/env node
/**
 * `lim-boat` with the same commands, JSON, exit codes and refusals, and no VM, network or key. For
 * a dev server, set FAKE_LIM_BOAT_DIR to a scratch folder and T3CODE_LIM_BOAT_BIN to this file, and
 * steer it with a `control.json` in that folder (`BoatControl` in `BoatStandIn.ts`).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const HOUR_MS = 3_600_000;
const STOPPED =
  "the box has stopped, with its disk kept; lim-boat start brings it back, without what was running on it";
const DEFAULT_TEMPLATES = [
  {
    id: "node",
    label: "Node",
    description: "Node 24, pnpm and Docker, with the repo's dependencies installed",
    size: "4 vCPU, 8 GB",
    default: true,
    prepared: true,
  },
  {
    id: "browser",
    label: "Browser",
    description: "The node template plus Chrome and Playwright",
    size: "8 vCPU, 16 GB",
    default: false,
    // What lim-boat prints when it cannot reach Boat.
    prepared: null,
  },
];

const dir = process.env.FAKE_LIM_BOAT_DIR;
if (!dir) {
  console.error("lim-boat: the stand-in needs FAKE_LIM_BOAT_DIR");
  process.exit(125);
}
NodeFS.mkdirSync(dir, { recursive: true });
const readJson = (name, fallback) => {
  try {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8"));
  } catch {
    return fallback;
  }
};
const note = (text) => console.error(text);
const fail = (exit, message) => {
  note(`lim-boat: ${message}`);
  process.exit(exit);
};

const [command, ...args] = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const control = {
  approved: true,
  templates: DEFAULT_TEMPLATES,
  fail: {},
  ...readJson("control.json", {}),
};
const owner = process.env.LIM_BOAT_OWNER || process.env.T3CODE_THREAD_ID || "someone@here";
NodeFS.appendFileSync(
  NodePath.join(dir, "calls.jsonl"),
  `${JSON.stringify({ command, args, cwd: process.cwd(), owner: process.env.LIM_BOAT_OWNER ?? null, threadId: process.env.T3CODE_THREAD_ID ?? null })}\n`,
);

const git = (...gitArgs) => {
  const result = NodeChildProcess.spawnSync("git", gitArgs, { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
};
const top = git("rev-parse", "--show-toplevel");
if (top === null) fail(125, "not in a git checkout");
const mainCheckout =
  NodePath.resolve(git("rev-parse", "--git-common-dir")) ===
  NodePath.resolve(git("rev-parse", "--git-dir"));
const refusal =
  control.approved === false
    ? "this repo is not approved to go to Boat; Lee decides on others"
    : mainCheckout
      ? "this is a main checkout, and new files in it would go to the box; use a linked worktree (git worktree add)"
      : null;

const boxes = readJson("boxes.json", {});
const save = () => NodeFS.writeFileSync(NodePath.join(dir, "boxes.json"), JSON.stringify(boxes));
const box = boxes[top];
const status = (current) => ({
  box: current?.box ?? null,
  state: current?.state ?? null,
  createdAt: current?.createdAt ?? null,
  stopsAt: current?.stopsAt ?? null,
  prepared: false,
  repo: NodePath.basename(top),
  checkout: `stand-in:${top}`,
  owner: current?.owner ?? null,
  lastSync: current?.lastSync ?? null,
  refused: refusal,
  template: current?.template ?? null,
  setup: current?.setup ?? null,
  size: current?.size ?? null,
});
const needBox = () =>
  box ??
  fail(
    121,
    "this checkout has no box: none was started, or it was finished or deleted; lim-boat start gets one",
  );
const needRunning = () => {
  needBox();
  if (box.state.startsWith("stop")) fail(122, STOPPED);
  return box;
};
const failure = control.fail[command];
const failAsAsked = () => {
  if (failure?.notes) note(failure.notes);
  if (failure) fail(failure.exit, failure.stderr ?? `${command} failed`);
};

const templates = Array.isArray(control.templates) ? control.templates : [];

const start = async () => {
  if (refusal) fail(119, refusal);
  const secrets = git("ls-files", "--others", "--exclude-standard")
    .split("\n")
    .filter((file) => /(^|\/)\.env(\.|$)/.test(file));
  if (secrets.length > 0) {
    fail(119, `not sent, named like a secret and not ignored by git: ${secrets.join(", ")}`);
  }
  const wanted = option("--template");
  if (wanted !== undefined && !templates.some((template) => template.id === wanted)) {
    fail(118, `no template ${wanted} for this repo`);
  }
  if (box && wanted !== undefined && wanted !== box.template) {
    fail(
      118,
      `${box.box} was made from ${box.template}; finish it before you start another template`,
    );
  }
  if (failure && failure.keepsBox !== true) failAsAsked();
  const template =
    templates.find((entry) => entry.id === (wanted ?? box?.template)) ??
    templates.find((entry) => entry.default === true);
  const now = Date.now();
  const next = {
    box: box?.box ?? `bx_${Math.random().toString(36).slice(2, 10)}`,
    createdAt: box?.createdAt ?? new Date(now).toISOString(),
    template: box?.template ?? template?.id ?? null,
    size: box?.size ?? template?.size ?? null,
    owner,
    state: "ready",
    stopsAt: new Date(now + Number(option("--hours") ?? 2) * HOUR_MS).toISOString(),
    lastSync: box?.lastSync ?? null,
    setup: "running",
  };
  const steps = [
    box === undefined
      ? `${next.box} is a new box`
      : box.state.startsWith("stop")
        ? `${next.box} had stopped and is up again`
        : `this checkout already has ${next.box}`,
    "sent the branch",
    `running the ${next.template ?? "empty"} setup`,
  ];
  // Boat lists a box from the moment it is made, before anything is synced or set up.
  for (const step of steps) {
    boxes[top] = next;
    save();
    note(step);
    if (control.delayMs) await NodeTimersPromises.setTimeout(control.delayMs / steps.length);
  }
  next.lastSync = { at: new Date().toISOString(), commit: git("rev-parse", "HEAD") };
  Object.assign(next, { state: "idle", setup: failure ? "failed" : "done" });
  save();
  failAsAsked();
  console.log(JSON.stringify(status(boxes[top])));
  note(`${boxes[top].box} is ready`);
};

const commands = {
  status: () => {
    failAsAsked();
    console.log(JSON.stringify(status(box)));
    // Boat takes a moment to stop a box, so the first look after a finish still sees it stopping.
    if (box?.state === "stopping") {
      box.state = "stopped";
      save();
    }
  },
  templates: () => {
    if (control.templates === "unsupported") {
      note(
        `lim-boat: error: argument name: invalid choice: 'templates' (choose from start, status)`,
      );
      process.exit(2);
    }
    failAsAsked();
    // Only the repo decides here, so a main checkout lists its templates too.
    const listed = control.approved === false ? [] : templates;
    const refused = control.approved === false ? refusal : null;
    console.log(
      JSON.stringify(
        control.bareList ? listed : { repo: NodePath.basename(top), refused, templates: listed },
      ),
    );
  },
  start,
  extend: () => {
    needRunning();
    failAsAsked();
    box.stopsAt = new Date(Date.now() + Number(option("--hours") ?? 2) * HOUR_MS).toISOString();
    save();
    note(`${box.box} stops by itself at ${box.stopsAt}`);
  },
  back: () => {
    needRunning();
    failAsAsked();
    note("nothing new on the box");
  },
  finish: () => {
    needBox();
    if (args.includes("--discard")) {
      delete boxes[top];
      save();
      note(`deleted ${box.box}`);
      return;
    }
    needRunning();
    failAsAsked();
    note("nothing new on the box");
    box.state = "stopping";
    save();
    note(`stopped ${box.box}, with its disk kept; lim-boat start wakes it`);
  },
};

if (!(command in commands)) {
  note(`lim-boat: error: argument name: invalid choice: '${command}'`);
  process.exit(2);
}
await commands[command]();
