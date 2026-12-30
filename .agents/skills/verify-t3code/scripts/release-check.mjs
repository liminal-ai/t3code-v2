#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const USAGE = `usage:
  release-check.mjs pre --release <unpacked release dir> --run <run folder> [--prod-settings <path>] [--model <instance>=<slug> ...]
  release-check.mjs smoke <host|feelee> --run <run folder> [--providers a,b] [--model <instance>=<slug> ...]
exit 0 when every check's turn completed with the expected reply and every thread was archived, 1 when any did not, 2 on bad usage`;

const HOME = NodeOS.homedir();
const PROD = NodePath.join(HOME, "lim-v2/service/t3code/prod");
const PROD_DATA = NodePath.join(PROD, "data");
const PROD_USERDATA = NodePath.join(PROD_DATA, "userdata");
const ANTIGRAVITY_MANAGED = "tools/antigravity-acp";
const PROD_ENV_FILES = ["config/service.env", "config/cliproxy.env"].map((f) =>
  NodePath.join(PROD, f),
);
const ENVIRONMENTS = NodePath.join(HOME, "lim-v2/config/environments.json");
const LIM_THREAD = NodePath.join(HOME, "lim-v2/bin/lim-thread");
const LIMBASE_REPO = NodePath.join(HOME, "lim-v2/code/membase");
const LANE_SH = ".agents/skills/verify-limbase/scripts/lane.sh";
const RESERVED_PORTS = new Set([13977, 13987, 13995]);
const PROMPT = "Reply with the single word pong. Do not call tools or change files.";
export const SKILL_PROBE = "poteto-mode";
const FEELEE = {
  label: "feelee",
  via: "lim-builder",
  t3: "~/feelee/service/t3code/prod/current/t3",
  base: "~/feelee/service/t3code/prod/data",
  url: "https://lim-builder.tailb30114.ts.net:8465",
  project: "~/.cache/t3-release-smoke-feelee",
};
const SMOKE_PROVIDERS = ["claudeAgent", "codex", "antigravity"];
const TURN_TIMEOUT_MS = 240_000;
const PROBE_WAIT_MS = 30_000;
const PROBE_POLL_MS = 500;
const SCOPES = "--scope orchestration:read --scope orchestration:operate --ttl 30m";

export const SAFETY_SETTINGS = {
  continueThreadsAfterServerUpdate: false,
  autoResumeLimitedThreads: false,
  snoozeLimitedThreads: false,
  sidebarAutoSettleOnMerge: false,
  sidebarAutoSettleAfterDays: null,
  worktreeCleanup: { mode: "off" },
  defaultAutoPull: false,
  enableProviderUpdateChecks: false,
  projectSettingsOverrides: {},
};

const sha256 = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");

// Accounts a release check never signs in as or sends a prompt to. Their settings are still compared with
// prod's, and the report lists them as not tested. Every other enabled account must pass.
export const RESERVED = { codexSecurity: "not tested: Lee keeps this account for Daybreak only" };

export const DRIVERS = {
  claudeAgent: { model: "claude-haiku-5-5" },
  codex: { model: "gpt-6-astra" },
  cursor: {
    model: "grok-4.7",
    credentials: (id) => [`secrets/provider-auth-${sha256(`6:cursor${id}`)}.bin`],
  },
  antigravity: {
    model: "gemini-4-neon",
    credentials: (id) => [
      `providers/antigravity/${sha256(id)}/antigravity-acp/antigravity-oauth-token`,
    ],
  },
  muse: { model: "muse-ember-1.0" },
  pi: { model: "default" },
};

const isLimbase = (instance) =>
  instance.driver === "claudeAgent" && Boolean(instance.config?.limbaseHome);

const blank = (value) => !value?.trim();

const isMembaseHome = (entry) => entry?.name === "MEMBASE_HOME" && !blank(entry.value);

const hasMembaseHomeEnv = (instance) =>
  Array.isArray(instance.environment) && instance.environment.some(isMembaseHome);

const usesLimbase = (instance) => isLimbase(instance) || hasMembaseHomeEnv(instance);

function copyConfig(id, instance, { codexHome, codexShadowHome, limbaseHome }) {
  if (instance.driver === "codex") {
    const config = { ...instance.config, homePath: codexHome(id) };
    if (!blank(instance.config?.shadowHomePath)) config.shadowHomePath = codexShadowHome(id);
    return { ...instance, config };
  }
  if (isLimbase(instance)) return { ...instance, config: { ...instance.config, limbaseHome } };
  return instance;
}

export function copySettings(prod, scratch) {
  const instances = Object.entries(prod.providerInstances ?? {}).map(([id, instance]) => {
    const copy = copyConfig(id, instance, scratch);
    if (!hasMembaseHomeEnv(instance)) return [id, copy];
    const environment = instance.environment.map((entry) =>
      isMembaseHome(entry) ? { ...entry, value: scratch.limbaseHome } : entry,
    );
    return [id, { ...copy, environment }];
  });
  return { ...prod, ...SAFETY_SETTINGS, providerInstances: Object.fromEntries(instances) };
}

export function copyProblems(prod, copy) {
  const problems = [];
  for (const [id, source] of Object.entries(prod.providerInstances ?? {})) {
    const copied = copy.providerInstances?.[id];
    if (!copied) {
      problems.push(`${id}: missing from the copy`);
      continue;
    }
    for (const key of new Set([...Object.keys(source), ...Object.keys(copied)])) {
      if (key === "config") continue;
      if (key === "environment" && Array.isArray(source.environment)) {
        problems.push(...environmentProblems(id, source.environment, copied.environment));
      } else if (JSON.stringify(source[key]) !== JSON.stringify(copied[key])) {
        problems.push(`${id}: ${key} changed`);
      }
    }
    for (const key of Object.keys(source.config ?? {})) {
      const moved =
        (key === "homePath" && source.driver === "codex") ||
        (key === "shadowHomePath" && source.driver === "codex" && !blank(source.config[key])) ||
        (key === "limbaseHome" && isLimbase(source));
      const same = JSON.stringify(source.config[key]) === JSON.stringify(copied.config?.[key]);
      if (moved && same) problems.push(`${id}: config.${key} still points at prod`);
      if (!moved && !same) problems.push(`${id}: config.${key} changed`);
    }
    if (source.driver === "codex" && !copied.config?.homePath)
      problems.push(`${id}: config.homePath missing`);
  }
  return problems;
}

function environmentProblems(id, source, copied) {
  const after = Array.isArray(copied) ? copied : [];
  const problems = after.length === source.length ? [] : [`${id}: environment changed`];
  source.forEach((entry, index) => {
    const next = after[index];
    if (!isMembaseHome(entry)) {
      if (JSON.stringify(entry) !== JSON.stringify(next))
        problems.push(`${id}: environment.${entry?.name} changed`);
    } else if (!isMembaseHome(next)) {
      problems.push(`${id}: environment.MEMBASE_HOME missing`);
    } else if (next.value === entry.value) {
      problems.push(`${id}: environment.MEMBASE_HOME still points at prod`);
    } else if (JSON.stringify({ ...next, value: entry.value }) !== JSON.stringify(entry)) {
      problems.push(`${id}: environment.MEMBASE_HOME changed`);
    }
  });
  return problems;
}

const expandHome = (value, home) =>
  value === "~" ? home : /^~[/\\]/.test(value) ? NodePath.join(home, value.slice(2)) : value;

export function codexSeeds(config = {}, scratch, home = HOME) {
  const resolve = (value) =>
    NodePath.resolve(blank(value) ? NodePath.join(home, ".codex") : expandHome(value.trim(), home));
  const shared = resolve(config.homePath);
  const shadow = blank(config.shadowHomePath) ? undefined : resolve(config.shadowHomePath);
  return [
    {
      from: NodePath.join(shadow ?? shared, "auth.json"),
      to: NodePath.join(shadow ? scratch.shadowHome : scratch.home, "auth.json"),
    },
    {
      from: NodePath.join(shared, "config.toml"),
      to: NodePath.join(scratch.home, "config.toml"),
      optional: true,
    },
  ];
}

export function planRows(expected, candidate, settings, models = {}) {
  const reported = new Map(candidate.map((p) => [p.instanceId, p]));
  const enabled = [...expected, ...candidate].filter((p) => p.enabled);
  return [...new Set(enabled.map((p) => p.instanceId))].map((instance) => {
    const provider = reported.get(instance);
    const driver = provider?.driver ?? enabled.find((p) => p.instanceId === instance).driver;
    const row = {
      instance,
      driver,
      check: "pong",
      prompt: PROMPT,
      binaryPath: settings.providerInstances?.[instance]?.config?.binaryPath?.trim() || "(managed)",
      model: models[instance] ?? DRIVERS[driver]?.model ?? "",
      signIn: provider?.auth?.status,
    };
    if (!provider) return { ...row, error: "prod enables it, the release does not list it" };
    if (!provider.enabled)
      return { ...row, error: "prod enables it, the release reports it disabled" };
    if (Object.hasOwn(RESERVED, instance)) {
      // No turn will show a difference here, so the enabled state must match prod's in both directions.
      if (!expected.some((p) => p.instanceId === instance && p.enabled))
        return { ...row, error: "the release enables it, prod does not" };
      return { ...row, model: "", reserved: RESERVED[instance] };
    }
    if (!row.model)
      return {
        ...row,
        error: `no proof model for driver ${driver}; pass --model ${instance}=<slug>`,
      };
    return row;
  });
}

export function pickPort(ssListing, from = 14100, to = 14999) {
  const busy = new Set([...ssListing.matchAll(/:(\d+)\s/g)].map((m) => Number(m[1])));
  for (let port = from; port <= to; port++) {
    if (!busy.has(port) && !RESERVED_PORTS.has(port)) return port;
  }
  throw new Error(`no free port in ${from}-${to}`);
}

export function parseEnvFile(text) {
  const env = {};
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) env[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

export function parseModels(pairs = []) {
  return Object.fromEntries(
    pairs.map((pair) => {
      const at = pair.indexOf("=");
      if (at < 1 || at === pair.length - 1)
        throw new UsageError(`--model wants <instance>=<slug>, got ${pair}`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

export function antigravityRuntime({ binaryPath, provider, install }) {
  if (!blank(binaryPath)) return { source: "override", path: binaryPath.trim() };
  if (!provider?.installed) return { source: "none" };
  if (provider.setup?.canInstall === false) return { source: "path", version: provider.version };
  if (install?.installedVersion) return { source: "managed", version: install.installedVersion };
  return { source: "path", version: provider.version, incompatible: true };
}

export function describeRuntime(runtime) {
  if (runtime.source === "override") return runtime.path;
  if (runtime.source === "managed") return `managed ${runtime.version}`;
  if (runtime.source === "path")
    return `agy on PATH ${runtime.version ?? "(unversioned)"}${runtime.incompatible ? " (incompatible)" : ""}`;
  return "none";
}

// A profile's config/skills.json names the user's skill folder, and agy advertises each skill at
// its path there.
export const globalSkillPath = (home) =>
  NodePath.posix.join(home, ".gemini/config/skills", SKILL_PROBE, "SKILL.md");

export function skillProbe(path, text) {
  const marker = /^## +(.+)$/m.exec(text)?.[1].trim();
  return marker ? { path, marker } : { path, error: `${path} has no "## " heading to ask for` };
}

const skillPrompt = (path) =>
  `Use your read_file tool to read the file ${path}. Reply with only the text of the first line in that file that starts with "## ", leaving out the "## ". If read_file fails, reply with its exact error message. Do not call any other tool or change files.`;

export function addSkillReads(rows, probe) {
  return rows.flatMap((row) =>
    row.driver === "antigravity"
      ? [
          row,
          {
            ...row,
            check: "skill-read",
            prompt: skillPrompt(probe.path),
            expect: probe.marker,
            error: row.error ?? probe.error,
          },
        ]
      : [row],
  );
}

const DENIED = /permission denied|protection boundary|not permitted|access (?:is )?denied/i;
const bare = (reply) =>
  reply
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/^[`"'*]+|[`"'*.]+$/g, "")
    .trim();

const JUDGES = {
  pong: (reply) => (/^\W*pong\W*$/i.test(reply) ? undefined : reply || "empty reply"),
  "skill-read": (reply, row) => {
    if (bare(reply).toLowerCase() === row.expect.toLowerCase()) return undefined;
    if (DENIED.test(reply)) return `read_file denied: ${reply}`;
    return `expected "${row.expect}", got ${JSON.stringify(reply)}`;
  },
};

// ACP reports "Checking ..." on a ready, installed snapshot while its background check runs.
export const providerChecking = (provider) =>
  Boolean(provider.enabled) &&
  (/^Checking /i.test(provider.message ?? "") ||
    (provider.status === "warning" &&
      !provider.installed &&
      /has not been checked in this session yet/i.test(provider.message ?? "")));

// A probe still pending at the deadline fails its row in the table instead of stopping setup.
export async function settledProviders(
  read,
  { waitMs = PROBE_WAIT_MS, pollMs = PROBE_POLL_MS } = {},
) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const providers = await read();
    const pending = providers.filter(providerChecking);
    if (pending.length === 0) return providers;
    if (Date.now() >= deadline) {
      log(`still checking after ${waitMs} ms: ${pending.map((p) => p.instanceId).join(", ")}`);
      return providers;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export function turnFailure(row, turn) {
  if (turn.status !== "completed")
    return `turn ${turn.status ?? "ended without a status"}: ${turn.error ?? turn.reply ?? "no error text"}`;
  return JUDGES[row.check](turn.reply ?? "", row);
}

const cell = (value) =>
  String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ")
    .slice(0, 300);

export const passedRow = (row) => Boolean(row.pass && row.archived && !row.error);

const untested = (row) => Boolean(row.reserved && !row.error);

export function renderTable(rows) {
  const head =
    "instance|driver|check|binaryPath|model|sign-in|status|result|reply or error|thread|archived".split(
      "|",
    );
  const lines = rows.map((r) =>
    [
      r.instance,
      r.driver,
      r.check,
      r.binaryPath,
      r.model,
      r.signIn,
      r.status,
      untested(r) ? "NOT TESTED" : passedRow(r) ? "PASS" : "FAIL",
      r.error ?? r.reserved ?? r.reply,
      r.threadId,
      r.archived ? "yes" : "no",
    ]
      .map(cell)
      .join(" | "),
  );
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => " --- |").join("")}`,
    ...lines.map((l) => `| ${l} |`),
  ].join("\n");
}

const enabledIds = (providers) =>
  providers
    .filter((p) => p.enabled)
    .map((p) => p.instanceId)
    .join(", ");

export const passed = (rows) =>
  rows.some(passedRow) && rows.every((row) => passedRow(row) || untested(row));

export function tally(rows) {
  const counts = new Map();
  for (const row of rows.filter((r) => r.check && !untested(r))) {
    const count = counts.get(row.check) ?? { passed: 0, total: 0 };
    count.total++;
    if (passedRow(row)) count.passed++;
    counts.set(row.check, count);
  }
  const other = rows.filter((r) => !r.check).length;
  return [
    ...[...counts].map(([check, { passed, total }]) => `${check} ${passed}/${total} passed`),
    ...(other > 0 ? [`${other} setup or teardown failures`] : []),
    ...rows.filter(untested).map((r) => `${r.instance} not tested`),
  ].join(", ");
}

export const signedOut = (rows) =>
  rows
    .filter((r) => r.check === "pong" && r.signIn === "unauthenticated" && !untested(r))
    .map((r) => r.instance);

export function signedOutLine(rows) {
  const out = signedOut(rows);
  const skipped = rows.filter(untested).map((r) => r.instance);
  const scope = skipped.length > 0 ? ` (not counting untested ${skipped.join(", ")})` : "";
  return `Signed out per server.getConfig auth${scope}: ${out.length > 0 ? out.join(", ") : "none"}`;
}

class UsageError extends Error {}

const log = (message) => console.error(`release-check: ${message}`);

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { maxBuffer: 16 << 20, ...options },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
          error,
        }),
    );
    if (options.input !== undefined) child.stdin.end(options.input);
  });
}

async function runAuth(what, command, args, options) {
  const { code, stdout } = await run(command, args, options);
  if (code !== 0) throw new Error(`${what} exited ${code}; output withheld, it can hold a token`);
  return stdout;
}

async function must(command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new Error(
      `${NodePath.basename(command)} ${args[0] ?? ""} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(-400)}`,
    );
  }
  return result.stdout;
}

const lastJson = (text) => {
  const line = text
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("{"));
  return line ? JSON.parse(line) : undefined;
};

async function rpc(origin, token, tag, payload, { until, timeoutMs = 30_000 } = {}) {
  const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", origin), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!ticketResponse.ok)
    throw new Error(`websocket ticket returned HTTP ${ticketResponse.status}`);
  const { ticket } = await ticketResponse.json();
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("wsTicket", ticket);
  const socket = new WebSocket(url);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${tag} timed out`)), timeoutMs);
      socket.addEventListener("open", () =>
        socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })),
      );
      socket.addEventListener("error", () => reject(new Error(`${tag} websocket failed`)));
      socket.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.requestId !== "1") return;
        if (frame._tag === "Chunk" && until) {
          const hit = frame.values.find(until);
          if (!hit) return socket.send(JSON.stringify({ _tag: "Ack", requestId: "1" }));
          clearTimeout(timer);
          return resolve(hit);
        }
        if (frame._tag !== "Exit") return;
        clearTimeout(timer);
        if (frame.exit._tag === "Success" && until)
          reject(new Error(`${tag} ended before the state it waited for`));
        else if (frame.exit._tag === "Success") resolve(frame.exit.value);
        else reject(new Error(`${tag} failed: ${JSON.stringify(frame.exit).slice(0, 400)}`));
      });
    });
  } finally {
    socket.close();
  }
}

export async function runTurns(rows, startTurn) {
  const turnOn = async (row) => {
    log(`turn on ${row.instance} ${row.check} with ${row.model}`);
    row.started = true;
    const result = await startTurn(row);
    try {
      const turn = lastJson(result.stdout);
      row.threadId = turn?.threadId;
      row.status = turn?.status;
      row.reply = turn?.reply;
      row.error =
        turn !== undefined
          ? turnFailure(row, turn)
          : result.error?.code === "ABORT_ERR"
            ? "stopped by a signal before it replied"
            : result.error?.killed
              ? `no reply within ${TURN_TIMEOUT_MS / 1000} s`
              : (result.stderr || result.stdout).trim().slice(-300) || `exit ${result.code}`;
      row.pass = row.error === undefined;
    } catch (error) {
      row.pass = false;
      row.error = `unreadable turn output: ${error.message}`;
    }
  };
  const thrown = [];
  await Promise.all(
    rows
      .filter((r) => !r.error && !r.reserved)
      .map((row) => turnOn(row).catch((error) => thrown.push(error))),
  );
  if (thrown.length > 0) throw thrown[0];
}

const archiver = (origin, token) => (threadId) =>
  rpc(origin, token, "orchestration.dispatchCommand", {
    type: "thread.archive",
    commandId: `release-check-archive-${NodeCrypto.randomUUID()}`,
    threadId,
  });

const activeFamilyReader = (origin, token) => async (threadId) =>
  (await rpc(origin, token, "orchestration.getThreadFamily", { threadId })).threads;

async function descendants(active, rootId, parentOf) {
  const byId = new Map(active.map((t) => [t.id, t]));
  const owned = [];
  const unresolved = [];
  for (const thread of active) {
    if (thread.id === rootId) continue;
    const seen = new Set([thread.id]);
    let depth = 1;
    let id = thread.lineage.parentThreadId;
    try {
      while (id !== null && id !== rootId && !seen.has(id)) {
        seen.add(id);
        id = byId.has(id) ? byId.get(id).lineage.parentThreadId : await parentOf(id);
        depth += 1;
      }
    } catch (error) {
      unresolved.push({ id: thread.id, reason: `parent ${id} unreadable: ${error.message}` });
      continue;
    }
    if (id === rootId) owned.push({ id: thread.id, depth });
  }
  return { ids: owned.sort((a, b) => a.depth - b.depth).map((t) => t.id), unresolved };
}

async function archiveTree(row, { archive, show, family, parentOf }) {
  const checks = [];
  const unverified = [];
  let found = { ids: [], unresolved: [] };
  let discoveryError;
  if (family) {
    try {
      found = await descendants(await family(row.threadId), row.threadId, parentOf);
    } catch (error) {
      discoveryError = error.message;
      checks.push(`family discovery failed: ${error.message}`);
    }
  }
  row.children = found.ids;
  const failures = [];
  const failed = [];
  for (const id of [...row.children].reverse().concat(row.threadId)) {
    try {
      await archive(id);
    } catch (error) {
      failed.push(id);
      failures.push(id === row.threadId ? error.message : `${id}: ${error.message}`);
    }
  }
  const visible = [];
  const unresolved = [...found.unresolved];
  try {
    if ((await show(row.threadId))?.thread?.archived !== true) visible.push(row.threadId);
  } catch (error) {
    checks.push(`archive check failed: ${error.message}`);
    unverified.push(row.threadId);
  }
  if (family) {
    try {
      const after = await family(row.threadId);
      const left = await descendants(after, row.threadId, parentOf);
      const owned = new Set([...row.children, ...left.ids]);
      visible.push(...after.filter((t) => owned.has(t.id)).map((t) => t.id));
      unresolved.push(...left.unresolved);
    } catch (error) {
      checks.push(`family check failed: ${error.message}`);
      unverified.push(...row.children, ...failed);
    }
  }
  const reasons = new Map(unresolved.map((u) => [`${u.id}: ${u.reason}`, u.id]));
  return {
    visible: [...new Set(visible)],
    unverified,
    failures,
    checks,
    discoveryError,
    unresolved: reasons,
  };
}

export async function archiveOwn(rows, { title, archive, show, list, family }) {
  const parents = new Map();
  const parentOf = (id) => {
    if (!parents.has(id))
      parents.set(
        id,
        show(id).then((shown) => {
          if (shown?.thread === undefined) throw new Error("thread show returned no thread");
          return shown.thread.parentThreadId ?? shown.thread.lineage?.parentThreadId ?? null;
        }),
      );
    return parents.get(id);
  };
  let listed = [];
  let listFailed = false;
  const unfound = [];
  const stuck = [];
  const undiscovered = [];
  try {
    listed = await list();
  } catch (error) {
    listFailed = true;
    rows.push({ instance: "(thread list)", error: error.message });
  }
  for (const row of rows.filter((r) => !r.threadId))
    row.threadId = listed.find((t) => t.title === title(row))?.threadId;
  if (listFailed) {
    for (const row of rows.filter((r) => r.started && !r.threadId)) {
      row.archived = false;
      row.error =
        `${row.error ?? ""} (not archived: thread list failed, so its thread "${title(row)}" was not found)`.trim();
      unfound.push(`"${title(row)}"`);
    }
  }
  for (const row of rows.filter((r) => r.threadId)) {
    const { visible, unverified, failures, checks, discoveryError, unresolved } = await archiveTree(
      row,
      { archive, show, family, parentOf },
    );
    const problems = [
      failures.length > 0 && `archive failed: ${failures.join("; ")}`,
      ...checks,
      unresolved.size > 0 && `ancestry unresolved: ${[...unresolved.keys()].join("; ")}`,
      visible.length > 0 && `still visible after archive: ${visible.join(", ")}`,
    ].filter(Boolean);
    stuck.push(...visible, ...unverified, ...unresolved.values());
    if (discoveryError !== undefined) undiscovered.push(`${row.threadId} (${discoveryError})`);
    row.archived = problems.length === 0;
    if (!row.archived)
      row.error = `${row.error ?? row.reply ?? ""} (${problems.join("; ")})`.trim();
  }
  const leftovers = listed.filter(
    (t) =>
      !t.archived &&
      !rows.some((r) => r.threadId === t.threadId || r.children?.includes(t.threadId)),
  );
  return [
    stuck.length > 0 &&
      `Still visible after archive (unresolved): ${[...new Set(stuck)].join(", ")}`,
    undiscovered.length > 0 &&
      `Child threads not found because family discovery failed for: ${undiscovered.join(", ")}`,
    unfound.length > 0 &&
      `Not archived because the thread list failed, threads not found: ${unfound.join(", ")}`,
    leftovers.length > 0 &&
      `Left alone ${leftovers.length} unarchived threads this run did not start: ${leftovers.map((t) => t.threadId).join(", ")}`,
  ].filter(Boolean);
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM"];

// A listener replaces Node's default exit on these signals, so an interrupted run still archives,
// revokes its session, tears down and writes its report.
export async function runAndArchive(rows, facts, startTurn, archiveOptions) {
  const controller = new AbortController();
  const stop = (signal) => {
    if (controller.signal.aborted) return;
    log(`${signal}: stopping turns, then archiving this run's threads`);
    rows.push({ instance: "(interrupted)", error: `${signal} stopped the run` });
    controller.abort();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  try {
    await runTurns(rows, (row) =>
      startTurn(row, controller.signal).catch((error) => {
        controller.abort();
        throw error;
      }),
    );
  } finally {
    try {
      facts.push(...(await archiveOwn(rows, archiveOptions)));
      const hidden = rows.flatMap((r) => (r.archived ? [r.threadId, ...r.children] : []));
      if (hidden.length > 0)
        facts.push(
          `Archived ${hidden.length} threads this run started, hidden from the inbox and not deleted: ${hidden.join(", ")}`,
        );
    } finally {
      for (const signal of STOP_SIGNALS) process.off(signal, stop);
    }
  }
}

function writeReport(file, title, facts, rows) {
  const table = renderTable(rows);
  const verdict = passed(rows) ? "PASS" : "FAIL";
  const summary = [
    ...facts,
    signedOutLine(rows),
    `Passed: ${tally(rows) || "nothing ran"}`,
    `Verdict: ${verdict}`,
  ];
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(
    file,
    `# ${title}\n\n${summary.map((f) => `- ${f}`).join("\n")}\n\n${table}\n`,
  );
  console.log(table);
  log(`${verdict} (${tally(rows)}), wrote ${file}`);
  return verdict === "PASS" ? 0 : 1;
}

export function serverEnv(base, codexHome, envFiles = PROD_ENV_FILES) {
  const env = {};
  for (const key of "HOME USER LOGNAME SHELL LANG XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS".split(
    " ",
  )) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const file of envFiles) {
    if (NodeFS.existsSync(file))
      Object.assign(env, parseEnvFile(NodeFS.readFileSync(file, "utf8")));
  }
  for (const key of Object.keys(env)) if (key.startsWith("T3CODE_")) delete env[key];
  return {
    ...env,
    T3CODE_HOME: base,
    T3CODE_NO_BROWSER: "1",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
    T3CODE_TELEMETRY_ENABLED: "false",
    CODEX_HOME: codexHome,
  };
}

function copySecret(from, to) {
  NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true, mode: 0o700 });
  NodeFS.copyFileSync(NodeFS.realpathSync(from), to);
  NodeFS.chmodSync(to, 0o600);
}

export function stageScratch(
  { prod, expected, work, userdata, prodUserdata, home, limbaseHome },
  teardown,
) {
  const codexRoot = NodePath.join(work, "codex-home");
  const scrub = [
    codexRoot,
    NodePath.join(userdata, "secrets"),
    NodePath.join(userdata, "providers"),
    NodePath.join(userdata, "settings.json"),
  ];
  teardown.push(() => {
    for (const path of scrub) NodeFS.rmSync(path, { recursive: true, force: true });
    log(`deleted credential-bearing scratch: ${scrub.join(", ")}`);
  });
  const codexHome = (id) => NodePath.join(codexRoot, id);
  const codexShadowHome = (id) => NodePath.join(codexRoot, `${id}.shadow`);
  const settings = copySettings(prod, { codexHome, codexShadowHome, limbaseHome });
  const problems = copyProblems(prod, settings);
  if (problems.length > 0) throw new Error(`settings copy is not faithful: ${problems.join("; ")}`);
  NodeFS.writeFileSync(
    NodePath.join(userdata, "settings.json"),
    `${JSON.stringify(settings, null, 2)}\n`,
    { mode: 0o600 },
  );
  const unstaged = new Map();
  for (const { instanceId: id, driver } of expected) {
    if (Object.hasOwn(RESERVED, id)) continue;
    try {
      if (driver === "codex") {
        const scratch = { home: codexHome(id), shadowHome: codexShadowHome(id) };
        for (const seed of codexSeeds(prod.providerInstances?.[id]?.config, scratch, home)) {
          if (!seed.optional || NodeFS.existsSync(seed.from)) copySecret(seed.from, seed.to);
        }
      }
      for (const file of DRIVERS[driver]?.credentials?.(id) ?? []) {
        if (NodeFS.existsSync(NodePath.join(prodUserdata, file)))
          copySecret(NodePath.join(prodUserdata, file), NodePath.join(userdata, file));
      }
    } catch (error) {
      unstaged.set(id, `could not stage its credentials: ${error.message}`);
    }
  }
  return { settings, codexHome, unstaged };
}

async function startLimbaseLane(dir, releaseName, teardown) {
  const sha = /-lim\.([0-9a-f]{7,40})-/.exec(releaseName)?.[1];
  if (!sha) throw new Error(`cannot read the fork sha from ${releaseName}`);
  const repo = NodePath.dirname(
    (
      await must("git", [
        "-C",
        import.meta.dirname,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    ).trim(),
  );
  const pin = JSON.parse(
    await must("git", ["-C", repo, "show", `${sha}:vendor/limbase/pin.json`]),
  ).sourceSha;
  const src = NodePath.join(dir, "src");
  const lane = NodePath.join(dir, "lane");
  const laneSh = NodePath.join(src, LANE_SH);
  NodeFS.mkdirSync(dir, { mode: 0o700 });
  teardown.push(async () => {
    const failures = [];
    if (NodeFS.existsSync(NodePath.join(lane, "convex/container"))) {
      const down = await run(laneSh, ["down", lane]);
      if (down.code !== 0)
        failures.push(`lane.sh down exited ${down.code}: ${down.stderr.trim().slice(-200)}`);
    }
    if (NodeFS.existsSync(src)) {
      const removed = await run("git", ["-C", LIMBASE_REPO, "worktree", "remove", "--force", src]);
      if (removed.code !== 0) failures.push(`worktree remove exited ${removed.code}`);
    }
    NodeFS.rmSync(NodePath.join(lane, "home"), { recursive: true, force: true });
    if (failures.length > 0) throw new Error(`Limbase lane in ${dir}: ${failures.join("; ")}`);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  await must("git", ["-C", LIMBASE_REPO, "worktree", "add", "--detach", src, pin]);
  await must("pnpm", ["install", "--frozen-lockfile"], { cwd: src });
  await must(laneSh, ["up", lane]);
  const env = { ...process.env, MEMBASE_HOME: NodePath.join(lane, "home") };
  const enrolled = (
    await must("pnpm", ["exec", "limbase", "enroll", "--name", "release-check"], {
      cwd: src,
      env,
    })
  ).trim();
  const approval = enrolled.split("\n").at(-1);
  const adminKey = NodePath.join(lane, "convex/admin.key");
  await must(
    "pnpm",
    ["exec", "limbase", "machine", "approve", "--yes", "--admin-key-file", adminKey, approval],
    { cwd: src, env },
  );
  const doctor = await must(laneSh, ["doctor", lane]);
  if (!/limbase api \d+ convex \S+ ok/.test(doctor))
    throw new Error(`lane doctor did not report ok: ${doctor.trim().slice(-200)}`);
  log(`Limbase lane up at pin ${pin.slice(0, 8)}`);
}

function liveServerPid(userdata) {
  try {
    const { pid } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(userdata, "server-runtime.json"), "utf8"),
    );
    return NodeFS.existsSync(`/proc/${pid}`) ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function waitFor(check, what, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

async function stopServer(pid, cwd) {
  if (!groupAlive(pid)) return;
  const actual = NodeFS.readlinkSync(`/proc/${pid}/cwd`);
  if (actual !== cwd)
    throw new Error(`refusing to stop pid ${pid}: its cwd is ${actual}, not ${cwd}`);
  process.kill(-pid, "SIGTERM");
  try {
    await waitFor(() => !groupAlive(pid), `server group ${pid} to exit`, 20_000);
  } catch {
    process.kill(-pid, "SIGKILL");
  }
  log(`stopped server group ${pid}`);
}

export async function startServer({ t3, args, cwd, env, logFile, origin }, teardown) {
  const logFd = NodeFS.openSync(logFile, "w", 0o600);
  const server = NodeChildProcess.spawn(t3, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  NodeFS.closeSync(logFd);
  let spawnError;
  server.on("error", (error) => {
    spawnError = error;
  });
  server.unref();
  if (server.pid) {
    teardown.push(() => stopServer(server.pid, cwd));
    log(`started ${NodePath.basename(NodePath.dirname(t3))} as pid ${server.pid}`);
  }
  await waitFor(
    async () => {
      if (spawnError)
        throw new Error(`could not start ${t3}: ${spawnError.code ?? spawnError.message}`);
      if (server.exitCode !== null || server.signalCode !== null)
        throw new Error(
          `server exited (${server.exitCode ?? server.signalCode}) before it listened; see ${logFile}`,
        );
      return (await fetch(origin).catch(() => undefined))?.status === 200;
    },
    `${origin} to answer 200`,
    120_000,
  );
  return server.pid;
}

async function antigravityRuntimes(origin, token, providers, settings) {
  const runtimes = new Map();
  for (const provider of providers.filter((p) => p.enabled && p.driver === "antigravity")) {
    const { instanceId } = provider;
    const install = await rpc(
      origin,
      token,
      "provider.install.subscribe",
      { instanceId },
      { until: () => true },
    );
    runtimes.set(
      instanceId,
      antigravityRuntime({
        binaryPath: settings.providerInstances?.[instanceId]?.config?.binaryPath,
        provider,
        install,
      }),
    );
  }
  return runtimes;
}

export function hostEntry(host) {
  if (host?.toLowerCase() === FEELEE.label) return FEELEE;
  const { environments } = JSON.parse(NodeFS.readFileSync(ENVIRONMENTS, "utf8"));
  const entry = environments.find((e) =>
    host === undefined
      ? e.ssh === "local"
      : [e.label, e.ssh].some((n) => n?.toLowerCase() === host.toLowerCase()),
  );
  if (!entry) throw new UsageError(`no host ${host ?? "with ssh local"} in ${ENVIRONMENTS}`);
  return { ...entry, via: entry.label, project: "~/.cache/t3-release-smoke" };
}

const onHost = (path) => `"$HOME"/${path.replace(/^~\//, "")}`;
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

export async function withHostSession(host, rows, use) {
  const found = hostEntry(host);
  const entry = { ...found, t3: onHost(found.t3), base: onHost(found.base) };
  const sh = (command) => must(LIM_THREAD, [entry.via, "sh", command]);
  let session;
  try {
    const issued = await runAuth(`auth session issue on ${entry.label}`, LIM_THREAD, [
      entry.via,
      "sh",
      `${entry.t3} auth session issue --base-dir ${entry.base} ${SCOPES} --label release-check --json`,
    ]);
    try {
      session = JSON.parse(issued);
    } catch {
      throw new Error(`auth session issue on ${entry.label} printed no session JSON`);
    }
    const { providers } = await rpc(entry.url, session.token, "server.getConfig", {});
    return await use({ ...entry, sh, token: session.token, providers });
  } finally {
    if (session?.sessionId) {
      await runAuth(`auth session revoke ${session.sessionId} on ${entry.label}`, LIM_THREAD, [
        entry.via,
        "sh",
        `${entry.t3} auth session revoke --base-dir ${entry.base} ${session.sessionId}`,
      ]).catch((error) => {
        rows.push({ instance: "(teardown)", error: error.message });
        log(`teardown: ${error.message}`);
      });
    }
  }
}

async function pre(options) {
  if (!options.release || !options.run) throw new UsageError("pre needs --release and --run");
  const release = NodePath.resolve(options.release);
  const t3 = NodePath.join(release, "t3");
  if (!NodeFS.existsSync(t3)) throw new UsageError(`${t3} does not exist`);
  const name = NodePath.basename(release);
  const runDir = NodePath.resolve(options.run);
  const work = NodePath.join(runDir, "scratch/release-check", name);
  const base = NodePath.join(work, "base");
  const userdata = NodePath.join(base, "userdata");
  const project = NodePath.join(work, "project");
  const live = liveServerPid(userdata);
  if (live) throw new Error(`a server (pid ${live}) still runs on ${base}; stop it first`);
  const prodSettingsPath = NodePath.resolve(
    options["prod-settings"] ?? NodePath.join(PROD_USERDATA, "settings.json"),
  );
  const prod = JSON.parse(NodeFS.readFileSync(prodSettingsPath, "utf8"));
  const models = parseModels(options.model);
  const title = titler();
  const laneDir = NodePath.join(work, `limbase-${NodeCrypto.randomUUID().slice(0, 8)}`);

  const teardown = [];
  const rows = [];
  const facts = [
    `Release \`${name}\`, t3 sha256 \`${sha256(NodeFS.readFileSync(t3))}\``,
    `Settings copied from \`${prodSettingsPath}\` with every provider instance kept, codex homes and shadow homes moved to scratch, Limbase homes and \`MEMBASE_HOME\` moved to a throwaway lane`,
  ];
  try {
    const { expected, prodRuntimes } = await withHostSession(
      undefined,
      rows,
      async ({ label, url, token, providers }) => {
        facts.push(`Enabled on prod (\`${label}\` server.getConfig): ${enabledIds(providers)}`);
        return {
          expected: providers.filter((p) => p.enabled),
          prodRuntimes: await antigravityRuntimes(url, token, providers, prod),
        };
      },
    );
    if (NodeFS.existsSync(base)) await must("chmod", ["-R", "u+w", base]);
    NodeFS.rmSync(base, { recursive: true, force: true });
    NodeFS.rmSync(NodePath.join(work, "codex-home"), { recursive: true, force: true });
    NodeFS.mkdirSync(userdata, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(project, { recursive: true });
    if (!NodeFS.existsSync(NodePath.join(project, ".git")))
      await must("git", ["init", "-q", project]);
    if ([...prodRuntimes.values()].some((r) => r.source === "managed")) {
      NodeFS.mkdirSync(NodePath.join(base, "tools"), { recursive: true });
      await must("cp", [
        "-a",
        "--reflink=auto",
        NodePath.join(PROD_DATA, ANTIGRAVITY_MANAGED),
        NodePath.join(base, ANTIGRAVITY_MANAGED),
      ]);
      facts.push(
        `Prod runs Antigravity's managed runtime, so its \`${ANTIGRAVITY_MANAGED}\` was copied into the scratch base`,
      );
    }
    const { settings, codexHome, unstaged } = stageScratch(
      {
        prod,
        expected,
        work,
        userdata,
        prodUserdata: PROD_USERDATA,
        home: HOME,
        limbaseHome: NodePath.join(laneDir, "lane/home"),
      },
      teardown,
    );

    let laneError;
    if (Object.values(prod.providerInstances ?? {}).some(usesLimbase)) {
      try {
        await startLimbaseLane(laneDir, name, teardown);
      } catch (error) {
        laneError = `Limbase lane failed: ${error.message}`;
        log(laneError);
      }
    }

    const port = pickPort(await must("ss", ["-H", "-ltnp"]));
    const origin = `http://127.0.0.1:${port}`;
    const env = serverEnv(base, codexHome("codex"));
    const logFile = NodePath.join(work, "serve.log");
    const pid = await startServer(
      {
        t3,
        args: [
          ..."serve --host 127.0.0.1 --port".split(" "),
          String(port),
          "--base-dir",
          base,
          "--no-browser",
        ],
        cwd: project,
        env,
        logFile,
        origin,
      },
      teardown,
    );
    const listener = await must("ss", ["-H", "-ltnp", `sport = :${port}`]);
    if (!listener.includes(`pid=${pid},`))
      throw new Error(`port ${port} is not held by pid ${pid}: ${listener.trim()}`);
    facts.push(`Server pid ${pid} on 127.0.0.1:${port}, log \`${logFile}\``);

    const t3Run = (args, extra) => run(t3, args, { cwd: project, env, ...extra });
    const issued = await runAuth(
      "auth session issue on the scratch server",
      t3,
      [
        ..."auth session issue --token-only --label release-check".split(" "),
        ...SCOPES.split(" "),
        ..."--scope providers:manage --base-dir".split(" "),
        base,
      ],
      { env },
    );
    const token = issued.trim();
    const providers = await settledProviders(
      async () => (await rpc(origin, token, "server.getConfig", {})).providers,
    );
    facts.push(`Enabled by the release: ${enabledIds(providers)}`);
    const releaseRuntimes = await antigravityRuntimes(origin, token, providers, settings);
    for (const [instance, runtime] of releaseRuntimes) {
      const before = prodRuntimes.get(instance);
      facts.push(
        `${instance}: prod runs ${before ? describeRuntime(before) : "(not enabled)"}, the release resolves ${describeRuntime(runtime)}`,
      );
    }
    const skillPath = globalSkillPath(HOME);
    const probe = await loadSkillProbe(skillPath, () => NodeFS.readFileSync(skillPath, "utf8"));
    facts.push(probeFact(probe));
    rows.push(...addSkillReads(planRows(expected, providers, settings, models), probe));
    for (const row of rows) {
      if (laneError && usesLimbase(settings.providerInstances?.[row.instance] ?? {}))
        row.error = laneError;
      row.error ??= unstaged.get(row.instance);
      const runtime = releaseRuntimes.get(row.instance);
      if (!runtime) continue;
      row.binaryPath = describeRuntime(runtime);
      if (runtime.source === "none") row.error ??= "the release resolves no Antigravity executable";
    }
    await must(t3, ["project", "add", "--base-dir", base, project], { cwd: project, env });
    await runAndArchive(
      rows,
      facts,
      (row, signal) =>
        t3Run(
          [
            ..."thread start --wait --json --base-dir".split(" "),
            base,
            "--title",
            title(row),
            "--provider",
            row.instance,
            "--model",
            row.model,
            ".",
            row.prompt,
          ],
          { timeout: TURN_TIMEOUT_MS, signal },
        ),
      {
        title,
        archive: archiver(origin, token),
        family: activeFamilyReader(origin, token),
        show: async (id) =>
          lastJson((await t3Run(["thread", "show", "--base-dir", base, "--json", id])).stdout),
        list: async () =>
          JSON.parse(
            await must(t3, ["thread", "list", "--json", "--base-dir", base], {
              cwd: project,
              env,
            }),
          ),
      },
    );
  } catch (error) {
    rows.push({ instance: "(setup)", error: error.message });
    log(error.message);
  } finally {
    for (const step of teardown.reverse()) {
      try {
        await step();
      } catch (error) {
        rows.push({ instance: "(teardown)", error: error.message });
        log(`teardown: ${error.message}`);
      }
    }
  }
  return writeReport(
    NodePath.join(runDir, "proof", `release-check-${name}.md`),
    `Release check for ${name}`,
    facts,
    rows,
  );
}

function titler() {
  const nonce = NodeCrypto.randomUUID().slice(0, 8);
  return (row) => `release-check ${nonce} ${row.instance} ${row.check}`;
}

async function loadSkillProbe(path, read) {
  try {
    return skillProbe(path, await read());
  } catch (error) {
    return { path, error: `cannot read ${path}: ${error.message}` };
  }
}

const probeFact = (probe) =>
  `Skill read probe: \`${probe.path}\`, ${probe.error ?? `expects "${probe.marker}", its first "## " heading`}`;

async function smoke(host, options) {
  if (!host || !options.run) throw new UsageError("smoke needs <host> and --run");
  const models = parseModels(options.model);
  const title = titler();
  const rows = [];
  const facts = [];
  try {
    await withHostSession(host, rows, async (entry) => {
      const { label, via, url, t3, base, sh, token, providers } = entry;
      facts.push(
        `Host \`${label}\` at ${url}`,
        `Version \`${(await sh(`${t3} --version`)).trim()}\``,
        `Enabled on the host: ${enabledIds(providers)}`,
      );
      const settings = JSON.parse(await sh(`cat ${base}/userdata/settings.json`));
      const planned = planRows(providers, providers, settings, models);
      const wanted =
        options.providers?.split(",").filter(Boolean) ??
        SMOKE_PROVIDERS.filter((id) => planned.some((r) => r.instance === id));
      const picked = wanted.map(
        (id) =>
          planned.find((r) => r.instance === id) ?? {
            instance: id,
            check: "pong",
            error: "not enabled on this host",
          },
      );
      const runtimes = await antigravityRuntimes(
        url,
        token,
        providers.filter((p) => wanted.includes(p.instanceId)),
        settings,
      );
      for (const row of picked) {
        const runtime = runtimes.get(row.instance);
        if (!runtime) continue;
        row.binaryPath = describeRuntime(runtime);
        if (runtime.source === "none") row.error ??= "the host resolves no Antigravity executable";
      }
      const skillPath = globalSkillPath((await sh('printf %s "$HOME"')).trim());
      const probe = await loadSkillProbe(skillPath, () => sh(`cat ${quote(skillPath)}`));
      facts.push(probeFact(probe));
      rows.push(...addSkillReads(picked, probe));
      const project = (
        await sh(
          `p=${onHost(entry.project)}; mkdir -p "$p" && cd "$p" && { [ -d .git ] || git init -q; } && { ${t3} project add --base-dir ${base} "$p" >/dev/null 2>&1 || true; } && printf %s "$p"`,
        )
      ).trim();
      facts.push(`Scratch project \`${project}\` on the host`);
      const onBox = (command, options) => run(LIM_THREAD, [via, "sh", command], options);
      await runAndArchive(
        rows,
        facts,
        (row, signal) =>
          onBox(
            `${t3} thread start --base-dir ${base} --title ${quote(title(row))} --wait --json --provider ${quote(row.instance)} --model ${quote(row.model)} ${quote(project)} -`,
            { input: row.prompt, timeout: TURN_TIMEOUT_MS, signal },
          ),
        {
          title,
          archive: archiver(url, token),
          family: activeFamilyReader(url, token),
          show: async (id) =>
            lastJson(
              (await onBox(`${t3} thread show --base-dir ${base} --json ${quote(id)}`)).stdout,
            ),
          list: async () =>
            JSON.parse(
              await sh(`${t3} thread list --base-dir ${base} --project ${quote(project)} --json`),
            ),
        },
      );
    });
  } catch (error) {
    rows.push({ instance: "(setup)", error: error.message });
    log(error.message);
  }
  return writeReport(
    NodePath.join(NodePath.resolve(options.run), "proof", `smoke-${host}.md`),
    `Release smoke on ${host}`,
    facts,
    rows,
  );
}

async function main(argv) {
  const { values, positionals } = NodeUtil.parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      release: { type: "string" },
      run: { type: "string" },
      "prod-settings": { type: "string" },
      model: { type: "string", multiple: true },
      providers: { type: "string" },
    },
  });
  const [command, host, ...extra] = positionals;
  const modes = {
    pre: { flags: ["release", "run", "prod-settings", "model"], hosts: 0 },
    smoke: { flags: ["run", "providers", "model"], hosts: 1 },
  };
  const mode = modes[command];
  if (!mode) throw new UsageError(`unknown command ${command ?? "(none)"}`);
  const foreign = Object.keys(values).filter((flag) => !mode.flags.includes(flag));
  if (foreign.length > 0)
    throw new UsageError(`${command} does not take ${foreign.map((f) => `--${f}`).join(", ")}`);
  if (extra.length > 0 || (mode.hosts === 0 && host !== undefined))
    throw new UsageError(`${command} got an extra argument`);
  return command === "pre" ? pre(values) : smoke(host, values);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      const usage = error instanceof UsageError || String(error.code).startsWith("ERR_PARSE_ARGS");
      console.error(usage ? `${error.message}\n${USAGE}` : error.stack);
      process.exit(usage ? 2 : 1);
    },
  );
}
