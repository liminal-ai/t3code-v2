import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  addSkillReads,
  antigravityRuntime,
  archiveOwn,
  codexSeeds,
  copyProblems,
  copySettings,
  describeRuntime,
  DRIVERS,
  globalSkillPath,
  hostEntry,
  parseEnvFile,
  parseModels,
  passed,
  pickPort,
  planRows,
  providerChecking,
  renderTable,
  runAndArchive,
  runTurns,
  SAFETY_SETTINGS,
  serverEnv,
  settledProviders,
  signedOut,
  signedOutLine,
  SKILL_PROBE,
  skillProbe,
  stageScratch,
  startServer,
  tally,
  turnFailure,
} from "./release-check.mjs";

const SCRIPT = NodePath.join(import.meta.dirname, "release-check.mjs");
const REPO = NodePath.resolve(import.meta.dirname, "../../../..");

const prod = {
  sidebarAutoSettleAfterDays: 3,
  favorites: [{ provider: "antigravity", model: "gemini-4-neon" }],
  projectSettingsOverrides: { "/repo": { defaultAutoPull: true } },
  providerInstances: {
    claudeAgent: { driver: "claudeAgent", config: { idleCompaction: "off" } },
    codex: {
      driver: "codex",
      config: { binaryPath: "/bin/codex", homePath: "/prod/codex-home" },
    },
    cursor: { driver: "cursor", enabled: true },
    claudeLimbase: {
      driver: "claudeAgent",
      displayName: "Claude on Limbase",
      enabled: true,
      config: { limbaseHome: "/prod/limbase/home", binaryPath: "/prod/limbase/claude" },
    },
    antigravity: {
      driver: "antigravity",
      enabled: true,
      config: { binaryPath: "/home/u/.local/share/antigravity-cli/1.5.16/antigravity" },
    },
    old: { driver: "muse", enabled: false },
  },
};

const scratch = {
  codexHome: (id) => `/scratch/codex-home/${id}`,
  codexShadowHome: (id) => `/scratch/codex-home/${id}.shadow`,
  limbaseHome: "/scratch/lane/home",
};

const provider = (instanceId, driver, enabled = true) => ({ instanceId, driver, enabled });

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-check-test-"));

const UT_PREPARE_PROD_COPY_JQ = `
  .providerInstances as $instances | $safety[0] |
  .providerInstances = ($instances | with_entries(
    .value |= ({driver, displayName, config: (.config // {} | {limbaseHome} | with_entries(select(.value != null)))} | with_entries(select(.value != null)))
  ))
`;

NodeTest.test("the copy keeps every instance verbatim, binaryPath and enabled included", () => {
  const copy = copySettings(prod, scratch);
  NodeAssert.deepEqual(copyProblems(prod, copy), []);
  NodeAssert.equal(
    copy.providerInstances.antigravity.config.binaryPath,
    prod.providerInstances.antigravity.config.binaryPath,
  );
  NodeAssert.equal(copy.providerInstances.antigravity.enabled, true);
  NodeAssert.equal(copy.providerInstances.old.enabled, false);
  NodeAssert.deepEqual(copy.providerInstances.cursor, prod.providerInstances.cursor);
});

NodeTest.test(
  "codex homePath and Limbase homes move to scratch, nothing else in their config does",
  () => {
    const copy = copySettings(prod, scratch);
    NodeAssert.deepEqual(copy.providerInstances.codex.config, {
      binaryPath: "/bin/codex",
      homePath: "/scratch/codex-home/codex",
    });
    NodeAssert.deepEqual(copy.providerInstances.claudeLimbase.config, {
      limbaseHome: "/scratch/lane/home",
      binaryPath: "/prod/limbase/claude",
    });
    NodeAssert.equal(
      prod.providerInstances.codex.config.homePath,
      "/prod/codex-home",
      "input is not mutated",
    );
  },
);

NodeTest.test("a codex shadow home moves to scratch, and one left on prod fails the check", () => {
  const shadowed = {
    providerInstances: {
      work: { driver: "codex", config: { homePath: "~/.codex", shadowHomePath: "~/.codex-work" } },
      plain: { driver: "codex", config: { shadowHomePath: "  " } },
    },
  };
  const copy = copySettings(shadowed, scratch);
  NodeAssert.equal(
    copy.providerInstances.work.config.shadowHomePath,
    "/scratch/codex-home/work.shadow",
  );
  NodeAssert.equal(copy.providerInstances.plain.config.shadowHomePath, "  ");
  NodeAssert.deepEqual(copyProblems(shadowed, copy), []);
  const leaked = structuredClone(copy);
  leaked.providerInstances.work.config.shadowHomePath = "~/.codex-work";
  NodeAssert.deepEqual(copyProblems(shadowed, leaked), [
    "work: config.shadowHomePath still points at prod",
  ]);
});

NodeTest.test(
  "codex seeds read the account the prod layout uses, with ~ and blank resolved",
  () => {
    const to = { home: "/s/home", shadowHome: "/s/shadow" };
    NodeAssert.deepEqual(
      codexSeeds({ homePath: "~/.codex-a", shadowHomePath: "~/acct" }, to, "/h").map((s) => [
        s.from,
        s.to,
      ]),
      [
        ["/h/acct/auth.json", "/s/shadow/auth.json"],
        ["/h/.codex-a/config.toml", "/s/home/config.toml"],
      ],
    );
    NodeAssert.deepEqual(
      codexSeeds({ homePath: " " }, to, "/h").map((s) => s.from),
      ["/h/.codex/auth.json", "/h/.codex/config.toml"],
    );
    NodeAssert.equal(codexSeeds(undefined, to, "/h")[0].from, "/h/.codex/auth.json");
  },
);

NodeTest.test(
  "one codex account that cannot be staged fails only itself, and teardown leaves no copy or settings behind",
  async () => {
    const dir = tempDir();
    const home = NodePath.join(dir, "home");
    NodeFS.mkdirSync(NodePath.join(home, ".codex"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(home, ".codex/auth.json"), "{}");
    NodeFS.writeFileSync(NodePath.join(home, ".codex/config.toml"), "");
    const work = NodePath.join(dir, "work");
    const userdata = NodePath.join(work, "base/userdata");
    NodeFS.mkdirSync(userdata, { recursive: true });
    const teardown = [];
    const { unstaged } = stageScratch(
      {
        prod: {
          providerInstances: {
            second: { driver: "codex", config: { homePath: "~/missing" } },
            codex: { driver: "codex", config: {} },
          },
        },
        expected: [provider("second", "codex"), provider("codex", "codex")],
        work,
        userdata,
        prodUserdata: NodePath.join(dir, "prod-userdata"),
        home,
      },
      teardown,
    );
    NodeAssert.deepEqual([...unstaged.keys()], ["second"]);
    NodeAssert.match(unstaged.get("second"), /could not stage its credentials: ENOENT/);
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(work, "codex-home/codex/auth.json")));
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(userdata, "settings.json")));
    for (const step of teardown.reverse()) await step();
    const left = NodeFS.readdirSync(work, { recursive: true });
    NodeAssert.deepEqual(
      left.filter((f) => /auth\.json|config\.toml|settings\.json/.test(f)),
      [],
    );
    NodeFS.rmSync(dir, { recursive: true });
  },
);

NodeTest.test("only expected codex instances get a seeded home", async () => {
  const dir = tempDir();
  const work = NodePath.join(dir, "work");
  const userdata = NodePath.join(work, "base/userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  const teardown = [];
  stageScratch(
    {
      prod: { providerInstances: { off: { driver: "codex", enabled: false, config: {} } } },
      expected: [],
      work,
      userdata,
      prodUserdata: dir,
      home: NodePath.join(dir, "no-home"),
    },
    teardown,
  );
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(work, "codex-home")));
  for (const step of teardown.reverse()) await step();
  NodeFS.rmSync(dir, { recursive: true });
});

for (const [name, config] of Object.entries({
  direct: { homePath: "~/reserved" },
  shadow: { homePath: "~/reserved", shadowHomePath: "~/reserved-shadow" },
})) {
  NodeTest.test(`a reserved account's sign-in is never copied from a ${name} home`, () => {
    const dir = tempDir();
    const home = NodePath.join(dir, "home");
    for (const folder of [".codex", "reserved", "reserved-shadow"]) {
      NodeFS.mkdirSync(NodePath.join(home, folder), { recursive: true });
      for (const file of ["auth.json", "config.toml"])
        NodeFS.writeFileSync(NodePath.join(home, folder, file), "dummy");
    }
    const work = NodePath.join(dir, "work");
    const userdata = NodePath.join(work, "base/userdata");
    NodeFS.mkdirSync(userdata, { recursive: true });
    const { unstaged } = stageScratch(
      {
        prod: {
          providerInstances: {
            codex: { driver: "codex", config: {} },
            codexSecurity: { driver: "codex", config },
          },
        },
        expected: [provider("codex", "codex"), provider("codexSecurity", "codex")],
        work,
        userdata,
        prodUserdata: NodePath.join(dir, "prod-userdata"),
        home,
      },
      [],
    );
    const copied = NodeFS.readdirSync(work, { recursive: true }).filter((f) =>
      /auth\.json|config\.toml/.test(f),
    );
    NodeFS.rmSync(dir, { recursive: true });
    NodeAssert.deepEqual(copied.sort(), [
      "codex-home/codex/auth.json",
      "codex-home/codex/config.toml",
    ]);
    NodeAssert.equal(unstaged.size, 0);
  });
}

NodeTest.test("a t3 that cannot spawn rejects startup instead of crashing", async () => {
  const dir = tempDir();
  const t3 = NodePath.join(dir, "t3");
  NodeFS.writeFileSync(t3, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  const teardown = [];
  await NodeAssert.rejects(
    startServer(
      {
        t3,
        args: ["serve"],
        cwd: dir,
        env: {},
        logFile: NodePath.join(dir, "serve.log"),
        origin: "http://127.0.0.1:1",
      },
      teardown,
    ),
    /could not start .*t3: EACCES/,
  );
  NodeAssert.deepEqual(teardown, []);
  NodeFS.rmSync(dir, { recursive: true });
});

NodeTest.test("a flag from the other mode, or an extra argument, is bad usage", () => {
  for (const args of [
    ["pre", "--release", "/r", "--run", "/x", "--providers", "codex"],
    ["smoke", "box", "--run", "/x", "--release", "/r"],
    ["smoke", "box", "other", "--run", "/x"],
    ["pre", "box", "--release", "/r", "--run", "/x"],
  ]) {
    const result = NodeChildProcess.spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
    });
    NodeAssert.equal(result.status, 2, args.join(" "));
    NodeAssert.match(result.stderr, /usage:/);
  }
});

NodeTest.test("prod env files cannot set T3CODE_ keys on the scratch server", () => {
  const dir = tempDir();
  const file = NodePath.join(dir, "service.env");
  NodeFS.writeFileSync(file, "T3CODE_TAILSCALE_SERVE=1\nT3CODE_DEV_AUTH_TOKEN=x\nPATH=/p\n");
  const env = serverEnv("/scratch/base", "/scratch/codex", [file]);
  NodeAssert.equal(env.PATH, "/p");
  NodeAssert.deepEqual(
    Object.keys(env)
      .filter((k) => k.startsWith("T3CODE_"))
      .sort(),
    [
      "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
      "T3CODE_HOME",
      "T3CODE_NO_BROWSER",
      "T3CODE_TELEMETRY_ENABLED",
    ],
  );
  NodeFS.rmSync(dir, { recursive: true });
});

NodeTest.test("safety settings win over prod's, and other prod settings carry over", () => {
  const copy = copySettings(prod, scratch);
  for (const [key, value] of Object.entries(SAFETY_SETTINGS))
    NodeAssert.deepEqual(copy[key], value, key);
  NodeAssert.deepEqual(copy.favorites, prod.favorites);
});

NodeTest.test("the UT stripping jq fails the same check: binaryPath and enabled are gone", () => {
  const stripped = JSON.parse(
    NodeChildProcess.execFileSync(
      "jq",
      ["--argjson", "safety", JSON.stringify([SAFETY_SETTINGS]), UT_PREPARE_PROD_COPY_JQ],
      {
        input: JSON.stringify(prod),
      },
    ),
  );
  NodeAssert.equal(
    stripped.providerInstances.antigravity.config?.binaryPath,
    undefined,
    "UT copy boots the managed runtime",
  );
  const problems = copyProblems(prod, stripped);
  NodeAssert.ok(problems.includes("antigravity: enabled changed"), problems.join("\n"));
  NodeAssert.ok(problems.includes("antigravity: config.binaryPath changed"), problems.join("\n"));
  NodeAssert.ok(problems.includes("codex: config.homePath missing"), problems.join("\n"));
});

NodeTest.test("a copy that leaves codex on prod's home fails the check", () => {
  NodeAssert.deepEqual(copyProblems(prod, { ...prod }), [
    "codex: config.homePath still points at prod",
    "claudeLimbase: config.limbaseHome still points at prod",
  ]);
});

NodeTest.test("rows come from what the release enables, plus every instance prod enables", () => {
  const expected = [
    provider("claudeAgent", "claudeAgent"),
    provider("codex", "codex"),
    provider("cursor", "cursor"),
    provider("claudeLimbase", "claudeAgent"),
    provider("antigravity", "antigravity"),
    provider("old", "muse", false),
  ];
  const providers = [
    provider("claudeAgent", "claudeAgent"),
    provider("codex", "codex"),
    provider("cursor", "cursor"),
    provider("claudeLimbase", "claudeAgent"),
    provider("antigravity", "antigravity", false),
    provider("grok", "grok", false),
    provider("old", "muse", false),
  ];
  const rows = planRows(expected, providers, prod, { claudeLimbase: "claude-sonnet-5-5" });
  NodeAssert.deepEqual(
    rows.map((r) => [r.instance, r.model, r.error]),
    [
      ["claudeAgent", "claude-haiku-5-5", undefined],
      ["codex", "gpt-6-astra", undefined],
      ["cursor", "grok-4.7", undefined],
      ["claudeLimbase", "claude-sonnet-5-5", undefined],
      ["antigravity", "gemini-4-neon", "prod enables it, the release reports it disabled"],
    ],
  );
  NodeAssert.equal(rows.find((r) => r.instance === "codex").binaryPath, "/bin/codex");
  NodeAssert.equal(rows.find((r) => r.instance === "claudeAgent").binaryPath, "(managed)");
});

NodeTest.test("a Pi instance gets a proof model without --model", () => {
  NodeAssert.equal(DRIVERS.pi.model, "default");
  const [row] = planRows([provider("pi", "pi")], [provider("pi", "pi")], prod);
  NodeAssert.deepEqual([row.model, row.error], ["default", undefined]);
});

const piProd = {
  providerInstances: {
    pi: {
      driver: "pi",
      enabled: true,
      environment: [
        { name: "PI_CODING_AGENT_DIR", value: "/prod/pi-agent", sensitive: false },
        { name: "MEMBASE_HOME", value: "/prod/limbase/cloud/home", sensitive: false },
      ],
    },
    piBlank: {
      driver: "pi",
      environment: [{ name: "MEMBASE_HOME", value: "  ", sensitive: false }],
    },
  },
};

NodeTest.test("a MEMBASE_HOME environment entry moves to the lane, other entries stay", () => {
  const before = structuredClone(piProd);
  const copy = copySettings(piProd, scratch);
  NodeAssert.deepEqual(copy.providerInstances.pi.environment, [
    { name: "PI_CODING_AGENT_DIR", value: "/prod/pi-agent", sensitive: false },
    { name: "MEMBASE_HOME", value: "/scratch/lane/home", sensitive: false },
  ]);
  NodeAssert.equal(copy.providerInstances.pi.enabled, true);
  NodeAssert.deepEqual(copy.providerInstances.piBlank, piProd.providerInstances.piBlank);
  NodeAssert.deepEqual(piProd, before, "input is not mutated");
  NodeAssert.deepEqual(copyProblems(piProd, copy), []);
});

NodeTest.test("a copy that leaves MEMBASE_HOME on prod or changes another variable fails", () => {
  const copy = copySettings(piProd, scratch);
  const leaked = structuredClone(copy);
  leaked.providerInstances.pi.environment[1].value = "/prod/limbase/cloud/home";
  NodeAssert.deepEqual(copyProblems(piProd, leaked), [
    "pi: environment.MEMBASE_HOME still points at prod",
  ]);
  const dropped = structuredClone(copy);
  dropped.providerInstances.pi.environment.pop();
  NodeAssert.deepEqual(copyProblems(piProd, dropped), [
    "pi: environment changed",
    "pi: environment.MEMBASE_HOME missing",
  ]);
  const edited = structuredClone(copy);
  edited.providerInstances.pi.environment[0].value = "/elsewhere";
  edited.providerInstances.piBlank.environment[0].value = "/scratch/lane/home";
  NodeAssert.deepEqual(copyProblems(piProd, edited), [
    "pi: environment.PI_CODING_AGENT_DIR changed",
    "piBlank: environment.MEMBASE_HOME changed",
  ]);
  NodeAssert.deepEqual(copyProblems(piProd, { ...piProd }), [
    "pi: environment.MEMBASE_HOME still points at prod",
  ]);
});

const status = (driver, probe, enabled = true) => ({
  instanceId: driver,
  driver,
  enabled,
  installed: false,
  status: "warning",
  ...probe,
});

NodeTest.test("an enabled instance whose first status probe is pending counts as checking", () => {
  const pending = [
    status("claudeAgent", {
      message: "Claude provider status has not been checked in this session yet.",
    }),
    status("codex", { message: "Codex provider status has not been checked in this session yet." }),
    status("antigravity", { message: "Checking Antigravity availability." }),
    status("pi", { message: "Checking Pi CLI availability..." }),
    status("acpRegistry", { message: "Checking ACP Registry agent readiness..." }),
    status("acpRegistry", {
      installed: true,
      status: "ready",
      message: "Checking ACP authentication, models, and commands in the background...",
    }),
  ];
  for (const snapshot of pending) NodeAssert.ok(providerChecking(snapshot), snapshot.driver);
  const settled = [
    status("claudeAgent", { installed: true, status: "ready", message: "Ready" }),
    status("codex", { status: "error", message: "Codex CLI not found." }),
    status("antigravity", { message: "Antigravity is disabled in T3 Code settings." }, false),
    status("pi", { message: "Checking Pi CLI availability..." }, false),
    status("codex", {
      installed: true,
      status: "ready",
      message: "Codex provider status has not been checked in this session yet.",
    }),
    status("muse", { message: "Sign in to Muse Code." }),
  ];
  for (const snapshot of settled) NodeAssert.ok(!providerChecking(snapshot), snapshot.driver);
});

NodeTest.test(
  "setup waits for pending probes, and goes on with the last read when one sticks",
  async () => {
    const checking = status("pi", { message: "Checking Pi CLI availability..." });
    const ready = { ...checking, installed: true, status: "ready", message: "Ready" };
    const reads = [[checking], [checking], [ready]];
    NodeAssert.deepEqual(
      await settledProviders(async () => reads.shift(), { waitMs: 1_000, pollMs: 1 }),
      [ready],
    );
    NodeAssert.deepEqual(
      await settledProviders(async () => [checking], { waitMs: 20, pollMs: 5 }),
      [checking],
    );
  },
);

NodeTest.test("an instance the release drops, or one with no proof model, is a failure row", () => {
  const rows = planRows(
    [provider("cursor", "cursor"), provider("old", "muse", false)],
    [provider("fx", "fx"), provider("claudeAgent", "claudeAgent")],
    prod,
  );
  const byId = Object.fromEntries(rows.map((r) => [r.instance, r.error]));
  NodeAssert.equal(byId.fx, "no proof model for driver fx; pass --model fx=<slug>");
  NodeAssert.equal(byId.cursor, "prod enables it, the release does not list it");
  NodeAssert.ok(!("old" in byId));
});

NodeTest.test("an instance prod leaves disabled by its driver default gets no row", () => {
  const settings = { providerInstances: { muse: { driver: "muse", config: {} } } };
  const rows = planRows(
    [provider("muse", "muse", false)],
    [provider("muse", "muse", false)],
    settings,
  );
  NodeAssert.deepEqual(rows, []);
});

NodeTest.test("one malformed turn output fails only its row", async () => {
  const rows = [
    { instance: "a", check: "pong" },
    { instance: "b", check: "pong" },
  ];
  await runTurns(rows, async (row) =>
    row.instance === "a"
      ? { code: 0, stdout: '{"threadId":"t1","status":"completed","reply":"pong"}\n' }
      : { code: 0, stdout: "{not json\n" },
  );
  NodeAssert.equal(rows[0].pass, true);
  NodeAssert.equal(rows[0].threadId, "t1");
  NodeAssert.equal(rows[1].pass, false);
  NodeAssert.match(rows[1].error, /unreadable turn output/);
});

NodeTest.test("archiving touches only this run's threads and notes leftovers", async () => {
  const title = (row) => `release-check n1 ${row.instance}`;
  const rows = [
    { instance: "a", threadId: "t-a", pass: true },
    { instance: "b", pass: false, error: "timeout" },
    { instance: "c", pass: false, error: "no model" },
  ];
  const archived = [];
  const notes = await archiveOwn(rows, {
    title,
    archive: async (id) => archived.push(id),
    show: async (id) => ({ thread: { archived: true, id } }),
    list: async () => [
      { threadId: "t-a", title: title({ instance: "a" }) },
      { threadId: "t-b", title: title({ instance: "b" }) },
      { threadId: "old", title: "release-check n0 c" },
    ],
  });
  NodeAssert.deepEqual(archived, ["t-a", "t-b"]);
  NodeAssert.equal(rows[2].threadId, undefined);
  NodeAssert.deepEqual(notes, ["Left alone 1 unarchived threads this run did not start: old"]);
});

NodeTest.test(
  "a reserved account is compared but never signed in, prompted or counted as passed",
  async () => {
    const id = "codexSecurity";
    const both = [provider("claudeAgent", "claudeAgent"), provider(id, "codex")];
    const rows = planRows(both, both, prod);
    const turns = [];
    await runTurns(rows, async (row) => {
      turns.push(row.instance);
      return { stdout: JSON.stringify({ threadId: "t", status: "completed", reply: "pong" }) };
    });
    NodeAssert.deepEqual(turns, ["claudeAgent"]);
    rows[0].archived = true;
    NodeAssert.ok(passed(rows));
    NodeAssert.match(
      renderTable(rows),
      /\| codexSecurity \|.*\| NOT TESTED \| not tested: Lee keeps/,
    );
    NodeAssert.match(tally(rows), /^pong 1\/1 passed, codexSecurity not tested$/);
    NodeAssert.ok(!passed(rows.slice(1)));

    rows[0].pass = false;
    NodeAssert.ok(!passed(rows));
  },
);

NodeTest.test("a reserved account fails when prod and the release differ on enabling it", () => {
  const id = "codexSecurity";
  const other = provider("claudeAgent", "claudeAgent");
  const on = [other, provider(id, "codex")];
  const off = [other, provider(id, "codex", false)];
  const absent = [other];
  const cases = [
    [on, absent, "prod enables it, the release does not list it"],
    [on, off, "prod enables it, the release reports it disabled"],
    [off, on, "the release enables it, prod does not"],
    [absent, on, "the release enables it, prod does not"],
  ];
  for (const [expected, candidate, reason] of cases) {
    const row = planRows(expected, candidate, prod).find((r) => r.instance === id);
    NodeAssert.equal(row.error, reason);
    NodeAssert.ok(!passed([{ pass: true, archived: true }, row]));
    NodeAssert.ok(renderTable([row]).includes(`| FAIL | ${reason} |`));
  }
});

NodeTest.test("an error added to a reserved row after planning fails it and the run", () => {
  const both = [provider("claudeAgent", "claudeAgent"), provider("codexSecurity", "codex")];
  const rows = planRows(both, both, prod);
  Object.assign(rows[0], { pass: true, archived: true });
  NodeAssert.ok(passed(rows));
  rows[1].error = "Limbase lane failed";
  NodeAssert.ok(!passed(rows));
  NodeAssert.ok(renderTable(rows).includes("| FAIL | Limbase lane failed |"));
  NodeAssert.equal(tally(rows), "pong 1/2 passed");
});

NodeTest.test("the signed-out line names the untested accounts it leaves out", () => {
  const signedOutProvider = (id, driver) => ({
    ...provider(id, driver),
    auth: { status: "unauthenticated" },
  });
  const both = [
    provider("claudeAgent", "claudeAgent"),
    signedOutProvider("codexSecurity", "codex"),
  ];
  NodeAssert.equal(
    signedOutLine(planRows(both, both, prod)),
    "Signed out per server.getConfig auth (not counting untested codexSecurity): none",
  );
  const ordinary = [signedOutProvider("codex", "codex")];
  NodeAssert.equal(
    signedOutLine(planRows(ordinary, ordinary, prod)),
    "Signed out per server.getConfig auth: codex",
  );
});

NodeTest.test("an ordinary account only the release enables still gets a turn", () => {
  const [row] = planRows([], [provider("codex", "codex")], prod);
  NodeAssert.deepEqual([row.instance, row.error, row.reserved], ["codex", undefined, undefined]);
});

NodeTest.test("an archive failure fails its own row with the reason", async () => {
  const rows = [{ instance: "a", threadId: "t-a", pass: true, reply: "pong" }];
  await archiveOwn(rows, {
    title: () => "",
    archive: async () => {
      throw new Error("socket closed");
    },
    show: async () => undefined,
    list: async () => [],
  });
  NodeAssert.match(
    renderTable(rows),
    /\| a \|.*\| FAIL \| pong \(archive failed: socket closed; still visible after archive: t-a\) \| t-a \| no \|/,
  );
  NodeAssert.ok(!passed(rows));
});

const shell = (id, parentThreadId = null) => ({
  id,
  lineage: { parentThreadId, rootThreadId: "root" },
});

const fakeServer = (threads, alreadyArchived = []) => {
  const archived = new Set(alreadyArchived);
  const parentOf = (id) => threads.find((t) => t.id === id)?.lineage.parentThreadId ?? null;
  return {
    archived,
    archive: async (id) => archived.add(id),
    show: async (id) => ({
      thread: { id, archived: archived.has(id), parentThreadId: parentOf(id) },
    }),
    family: async () => threads.filter((t) => !archived.has(t.id)),
  };
};

NodeTest.test(
  "child threads of this run's threads are archived with them, and their relatives are not",
  async () => {
    const server = fakeServer([
      shell("root"),
      shell("t-a", "root"),
      shell("sub-1", "t-a"),
      shell("sub-2", "sub-1"),
      shell("sibling", "root"),
      shell("niece", "sibling"),
    ]);
    const rows = [{ instance: "a", check: "pong" }];
    const facts = [];
    const turn = { code: 0, stdout: '{"threadId":"t-a","status":"completed","reply":"pong"}\n' };
    await runAndArchive(rows, facts, async () => turn, {
      ...server,
      title: () => "",
      list: async () => [
        { threadId: "t-a", title: "" },
        { threadId: "control", title: "release-check other a pong" },
      ],
    });
    NodeAssert.deepEqual([...server.archived].sort(), ["sub-1", "sub-2", "t-a"]);
    NodeAssert.ok(passed(rows));
    NodeAssert.deepEqual(facts, [
      "Left alone 1 unarchived threads this run did not start: control",
      "Archived 3 threads this run started, hidden from the inbox and not deleted: t-a, sub-1, sub-2",
    ]);
  },
);

NodeTest.test(
  "an active grandchild under an already archived child is archived, and its relatives are not",
  async () => {
    const server = fakeServer(
      [
        shell("root"),
        shell("t-a", "root"),
        shell("sub-1", "t-a"),
        shell("sub-2", "sub-1"),
        shell("sibling", "root"),
        shell("niece", "sibling"),
      ],
      ["sub-1"],
    );
    const rows = [{ instance: "a", threadId: "t-a", pass: true }];
    await archiveOwn(rows, { ...server, title: () => "", list: async () => [] });
    NodeAssert.deepEqual([...server.archived].sort(), ["sub-1", "sub-2", "t-a"]);
    NodeAssert.deepEqual(rows[0].children, ["sub-2"]);
    NodeAssert.equal(rows[0].archived, true);
    NodeAssert.ok(passed(rows));
  },
);

NodeTest.test(
  "an unreadable archived parent fails the row instead of skipping its child",
  async () => {
    const server = fakeServer(
      [shell("t-a"), shell("sub-1", "t-a"), shell("sub-2", "sub-1")],
      ["sub-1"],
    );
    const rows = [{ instance: "a", threadId: "t-a", pass: true }];
    await archiveOwn(rows, {
      ...server,
      show: async (id) => {
        if (id === "sub-1") throw new Error("thread show timed out");
        return server.show(id);
      },
      title: () => "",
      list: async () => [],
    });
    NodeAssert.equal(rows[0].archived, false);
    NodeAssert.equal(
      rows[0].error,
      "(ancestry unresolved: sub-2: parent sub-1 unreadable: thread show timed out)",
    );
    NodeAssert.ok(!passed(rows));
  },
);

NodeTest.test("a child archive failure still names every thread left visible", async () => {
  const server = fakeServer([shell("t-a"), shell("sub-1", "t-a"), shell("sub-2", "sub-1")]);
  const rows = [{ instance: "a", threadId: "t-a", pass: true, reply: "pong" }];
  await archiveOwn(rows, {
    ...server,
    archive: async (id) => {
      if (id === "sub-1") throw new Error("has running delegated tasks");
    },
    title: () => "",
    list: async () => [],
  });
  NodeAssert.equal(
    rows[0].error,
    "pong (archive failed: sub-1: has running delegated tasks; still visible after archive: t-a, sub-1, sub-2)",
  );
  NodeAssert.match(
    renderTable(rows),
    /still visible after archive: t-a, sub-1, sub-2\) \| t-a \| no \|/,
  );
  NodeAssert.ok(!passed(rows));
});

NodeTest.test("a long archive error never hides an unresolved thread id", async () => {
  const server = fakeServer([
    shell("parent"),
    shell("child", "parent"),
    shell("grandchild", "child"),
  ]);
  const rows = [{ instance: "a", threadId: "parent", pass: true, reply: "pong" }];
  const facts = await archiveOwn(rows, {
    ...server,
    archive: async (id) => {
      if (id === "child") throw new Error(`has running delegated tasks ${"x".repeat(330)}`);
    },
    title: () => "",
    list: async () => [],
  });
  NodeAssert.doesNotMatch(renderTable(rows), /grandchild/);
  NodeAssert.deepEqual(facts, [
    "Still visible after archive (unresolved): parent, child, grandchild",
  ]);
});

NodeTest.test("a failed family discovery still archives the root and fails the row", async () => {
  const server = fakeServer([shell("parent")]);
  const rows = [{ instance: "a", threadId: "parent", pass: true, reply: "pong" }];
  let calls = 0;
  const facts = await archiveOwn(rows, {
    ...server,
    family: async (id) => {
      calls += 1;
      if (calls === 1) throw new Error("getThreadFamily timed out");
      return server.family(id);
    },
    title: () => "",
    list: async () => [],
  });
  NodeAssert.deepEqual([...server.archived], ["parent"]);
  NodeAssert.equal(rows[0].archived, false);
  NodeAssert.equal(rows[0].error, "pong (family discovery failed: getThreadFamily timed out)");
  NodeAssert.deepEqual(facts, [
    "Child threads not found because family discovery failed for: parent (getThreadFamily timed out)",
  ]);
  NodeAssert.ok(!passed(rows));
});

NodeTest.test(
  "a failed archive check keeps earlier archive errors and unverified ids",
  async () => {
    const server = fakeServer([
      shell("parent"),
      shell("child", "parent"),
      shell("grandchild", "child"),
    ]);
    const rows = [{ instance: "a", threadId: "parent", pass: true, reply: "pong" }];
    const facts = await archiveOwn(rows, {
      ...server,
      archive: async (id) => {
        if (id === "grandchild") throw new Error("archive request failed");
        server.archived.add(id);
      },
      show: async () => {
        throw new Error("thread show failed");
      },
      family: async () => {
        if (server.archived.size > 0) throw new Error("thread family failed");
        return server.family();
      },
      title: () => "",
      list: async () => [],
    });
    NodeAssert.equal(
      rows[0].error,
      "pong (archive failed: grandchild: archive request failed; archive check failed: thread show failed; family check failed: thread family failed)",
    );
    NodeAssert.deepEqual(facts, [
      "Still visible after archive (unresolved): parent, child, grandchild",
    ]);
    NodeAssert.ok(!passed(rows));
  },
);

NodeTest.test("a child thread still visible after archiving fails its row by id", async () => {
  const server = fakeServer([shell("t-a"), shell("sub-1", "t-a")]);
  const rows = [{ instance: "a", threadId: "t-a", pass: true }];
  await archiveOwn(rows, {
    ...server,
    archive: async (id) => id !== "sub-1" && server.archived.add(id),
    title: () => "",
    list: async () => [],
  });
  NodeAssert.equal(rows[0].archived, false);
  NodeAssert.equal(rows[0].error, "(still visible after archive: sub-1)");
  NodeAssert.ok(!passed(rows));
});

NodeTest.test("a child that will not archive still lets its parent archive", async () => {
  const server = fakeServer([shell("t-a"), shell("sub-1", "t-a"), shell("sub-2", "sub-1")]);
  const rows = [{ instance: "a", threadId: "t-a", pass: true, reply: "pong" }];
  await archiveOwn(rows, {
    ...server,
    archive: async (id) => {
      if (id === "sub-1") throw new Error("has running delegated tasks");
      server.archived.add(id);
    },
    title: () => "",
    list: async () => [],
  });
  NodeAssert.deepEqual([...server.archived], ["sub-2", "t-a"]);
  NodeAssert.equal(
    rows[0].error,
    "pong (archive failed: sub-1: has running delegated tasks; still visible after archive: sub-1)",
  );
  NodeAssert.ok(!passed(rows));
});

NodeTest.test("a failed thread list fails a started row whose thread was never found", async () => {
  const title = (row) => `release-check n1 ${row.instance} pong`;
  const rows = [
    { instance: "a", started: true, pass: false, error: "no reply within 240 s" },
    { instance: "b", pass: false, error: "not enabled on this host" },
  ];
  await archiveOwn(rows, {
    ...fakeServer([]),
    title,
    list: async () => {
      throw new Error("ssh: connect refused");
    },
  });
  NodeAssert.equal(
    rows[0].error,
    'no reply within 240 s (not archived: thread list failed, so its thread "release-check n1 a pong" was not found)',
  );
  NodeAssert.equal(rows[1].error, "not enabled on this host");
  NodeAssert.deepEqual(
    [rows[2].instance, rows[2].error],
    ["(thread list)", "ssh: connect refused"],
  );
  NodeAssert.ok(!passed(rows));
});

NodeTest.test("a turn that throws still archives the threads already started", async () => {
  const title = (row) => `release-check n1 ${row.instance} pong`;
  const server = fakeServer([]);
  const rows = [
    { instance: "a", check: "pong" },
    { instance: "b", check: "pong" },
  ];
  await NodeAssert.rejects(
    runAndArchive(
      rows,
      [],
      async (row) => {
        if (row.instance === "b") throw new Error("lim-thread crashed");
        return { code: 0, stdout: '{"threadId":"t-a","status":"completed","reply":"pong"}\n' };
      },
      {
        ...server,
        title,
        list: async () => [
          { threadId: "t-a", title: title({ instance: "a" }) },
          { threadId: "t-b", title: title({ instance: "b" }) },
        ],
      },
    ),
    /lim-thread crashed/,
  );
  NodeAssert.deepEqual([...server.archived].sort(), ["t-a", "t-b"]);
  NodeAssert.ok(rows.every((r) => r.archived));
});

NodeTest.test(
  "a turn that throws stops its siblings and waits for them before archiving",
  async () => {
    const title = (row) => `release-check n1 ${row.instance} pong`;
    const server = fakeServer([]);
    const rows = [
      { instance: "a", check: "pong" },
      { instance: "b", check: "pong" },
    ];
    let settled = false;
    await NodeAssert.rejects(
      runAndArchive(
        rows,
        [],
        async (row, signal) => {
          if (row.instance === "b") throw new Error("lim-thread crashed");
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          settled = true;
          return { code: 1, stdout: "", error: { code: "ABORT_ERR" } };
        },
        {
          ...server,
          title,
          list: async () => {
            NodeAssert.ok(settled, "the pending turn settled before archiving");
            return [
              { threadId: "t-a", title: title({ instance: "a" }) },
              { threadId: "t-b", title: title({ instance: "b" }) },
            ];
          },
        },
      ),
      /lim-thread crashed/,
    );
    NodeAssert.deepEqual([...server.archived].sort(), ["t-a", "t-b"]);
    NodeAssert.equal(rows[0].error, "stopped by a signal before it replied");
  },
);

NodeTest.test(
  "a signal stops the turns, archives, fails the run and removes its handlers",
  async () => {
    const listeners = () => ["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s));
    const before = listeners();
    const server = fakeServer([]);
    const rows = [{ instance: "a", check: "pong" }];
    await runAndArchive(
      rows,
      [],
      async (row, signal) => {
        process.emit("SIGTERM", "SIGTERM");
        return signal.aborted
          ? { code: 1, stdout: "", error: { code: "ABORT_ERR" } }
          : { code: 0, stdout: "" };
      },
      {
        ...server,
        title: (row) => `release-check n1 ${row.instance} pong`,
        list: async () => [{ threadId: "t-a", title: "release-check n1 a pong" }],
      },
    );
    NodeAssert.deepEqual([...server.archived], ["t-a"]);
    NodeAssert.equal(rows[0].error, "stopped by a signal before it replied");
    NodeAssert.deepEqual(
      [rows[1].instance, rows[1].error],
      ["(interrupted)", "SIGTERM stopped the run"],
    );
    NodeAssert.ok(!passed(rows));
    NodeAssert.deepEqual(listeners(), before);
  },
);

NodeTest.test("the port skips listeners and prod's ports", () => {
  const ss =
    'LISTEN 0 511 127.0.0.1:13987 0.0.0.0:* users:(("node",pid=1,fd=2))\nLISTEN 0 511 127.0.0.1:13988 0.0.0.0:*\n';
  NodeAssert.equal(pickPort(ss, 13987, 14000), 13989);
  NodeAssert.equal(pickPort("", 13977, 13978), 13978);
  NodeAssert.throws(() => pickPort("", 13995, 13995), /no free port/);
});

NodeTest.test("env files parse like systemd's", () => {
  NodeAssert.deepEqual(
    parseEnvFile('# note\nPATH=/a:/b\nKEY="quoted value"\nexport X=1\n\nbad line\n'),
    {
      PATH: "/a:/b",
      KEY: "quoted value",
      X: "1",
    },
  );
});

NodeTest.test("model overrides parse as instance=slug", () => {
  NodeAssert.deepEqual(parseModels(["codex=gpt-6.1-sol", "a=b=c"]), {
    codex: "gpt-6.1-sol",
    a: "b=c",
  });
  NodeAssert.throws(() => parseModels(["codex"]), /instance>=<slug/);
});

NodeTest.test("only a completed pong passes, and exit needs every row passed and archived", () => {
  const pong = { check: "pong" };
  NodeAssert.equal(turnFailure(pong, { status: "completed", reply: "Pong." }), undefined);
  NodeAssert.equal(turnFailure(pong, { status: "completed", reply: "ping pong" }), "ping pong");
  NodeAssert.equal(turnFailure(pong, { status: "failed", reply: "pong" }), "turn failed: pong");
  NodeAssert.ok(passed([{ pass: true, archived: true }]));
  NodeAssert.ok(!passed([{ pass: true, archived: false }]));
  NodeAssert.ok(!passed([]));
});

NodeTest.test("the terminal turn status decides a row, never the process exit code", async () => {
  const turn = (fields) => ({
    code: 0,
    stdout: `${JSON.stringify({ threadId: "t", ...fields })}\n`,
  });
  const outputs = {
    failed: turn({
      status: "failed",
      reply: null,
      error: "Failed to open antigravity provider session",
    }),
    waiting: turn({ status: "waiting", reply: null, error: null }),
    empty: turn({ status: "completed", reply: null, error: null }),
    late: {
      code: 1,
      stdout: `${JSON.stringify({ threadId: "t", status: "completed", reply: "pong" })}\n`,
    },
    silent: { code: 0, stdout: "", stderr: "ssh: connect refused\n" },
  };
  const rows = Object.keys(outputs).map((instance) => ({ instance, check: "pong" }));
  await runTurns(rows, async (row) => outputs[row.instance]);
  NodeAssert.deepEqual(
    rows.map((r) => [r.instance, r.status, r.pass, r.error]),
    [
      ["failed", "failed", false, "turn failed: Failed to open antigravity provider session"],
      ["waiting", "waiting", false, "turn waiting: no error text"],
      ["empty", "completed", false, "empty reply"],
      ["late", "completed", true, undefined],
      ["silent", undefined, false, "ssh: connect refused"],
    ],
  );
  for (const row of rows) row.archived = true;
  NodeAssert.equal(tally(rows), "pong 1/5 passed");
  NodeAssert.ok(!passed(rows));
});

NodeTest.test(
  "counts are per check, and sign-in failures are listed apart from turn results",
  () => {
    const rows = [
      {
        instance: "claudeAgent",
        check: "pong",
        signIn: "authenticated",
        pass: true,
        archived: true,
      },
      {
        instance: "antigravity",
        check: "pong",
        signIn: "unauthenticated",
        pass: false,
        error: "x",
      },
      { instance: "antigravity", check: "skill-read", signIn: "unauthenticated", error: "x" },
      { instance: "muse", check: "pong", signIn: "unknown", pass: true, archived: true },
      { instance: "(teardown)", error: "revoke failed" },
    ];
    NodeAssert.equal(
      tally(rows),
      "pong 2/3 passed, skill-read 0/1 passed, 1 setup or teardown failures",
    );
    NodeAssert.deepEqual(signedOut(rows), ["antigravity"]);
  },
);

NodeTest.test("each row carries its sign-in status from server.getConfig", () => {
  const rows = planRows(
    [provider("antigravity", "antigravity")],
    [{ ...provider("antigravity", "antigravity"), auth: { status: "unauthenticated" } }],
    prod,
  );
  NodeAssert.deepEqual(
    rows.map((r) => [r.instance, r.check, r.signIn]),
    [["antigravity", "pong", "unauthenticated"]],
  );
});

const snapshot = (fields) => ({
  ...provider("antigravity", "antigravity"),
  installed: true,
  setup: { canAuthenticate: true, canInstall: true },
  ...fields,
});

NodeTest.test("the Antigravity runtime is the one T3 resolves, in T3's order", () => {
  const cases = [
    {
      name: "compatible agy on PATH wins over a managed runtime",
      input: {
        binaryPath: "",
        provider: snapshot({ version: "1.5.29", setup: { canInstall: false } }),
        install: { installedVersion: "1.5.25" },
      },
      want: "agy on PATH 1.5.29",
    },
    {
      name: "managed runtime when no compatible agy is on PATH",
      input: { provider: snapshot({ version: "1.5.25" }), install: { installedVersion: "1.5.25" } },
      want: "managed 1.5.25",
    },
    {
      name: "a binaryPath override wins over both",
      input: {
        binaryPath: " ~/bin/agy ",
        provider: snapshot({ setup: { canInstall: false } }),
        install: { installedVersion: "1.5.25" },
      },
      want: "~/bin/agy",
    },
    {
      name: "an incompatible agy on PATH is the last resort",
      input: { provider: snapshot({ version: "1.4.0" }), install: { installedVersion: null } },
      want: "agy on PATH 1.4.0 (incompatible)",
    },
    {
      name: "nothing resolved",
      input: {
        provider: snapshot({ installed: false, version: null }),
        install: { installedVersion: null },
      },
      want: "none",
    },
  ];
  for (const { name, input, want } of cases)
    NodeAssert.equal(describeRuntime(antigravityRuntime(input)), want, name);
});

NodeTest.test("T3 still resolves Antigravity the way antigravityRuntime reads it", () => {
  const read = (file) =>
    NodeFS.readFileSync(NodePath.join(REPO, "apps/server/src/provider", file), "utf8");
  const installation = read("AntigravityInstallation.ts");
  const resolve = installation.slice(installation.indexOf('"AntigravityInstallation.resolve",'));
  const order = [
    "resolveOverride(override",
    'fromPath?._tag === "compatible"',
    "resolveManaged()",
    "fromPath !== null",
  ].map((step) => resolve.indexOf(step));
  NodeAssert.ok(
    order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
    "AntigravityInstallation.resolve changed order: override, compatible PATH, managed, any PATH",
  );
  NodeAssert.match(
    read("Drivers/AntigravityDriver.ts"),
    /settings\.binaryPath\.trim\(\) === "" &&\s*!\(observation\?\.pathCompatible \?\? false\)/,
    "setup.canInstall no longer means a blank binaryPath with no compatible agy on PATH",
  );
});

NodeTest.test(
  "T3 still points an Antigravity profile's skills.json at the user's skill folder",
  () => {
    const read = (file) =>
      NodeFS.readFileSync(NodePath.join(REPO, "apps/server/src/provider", file), "utf8");
    const auth = read("antigravityAuthSupport.ts");
    const sync = auth.slice(auth.indexOf("const syncAntigravityUserSkillsConfig"));
    NodeAssert.match(
      sync,
      /path\.join\(input\.profileDirectory, "config", "skills\.json"\)/,
      "syncAntigravityUserSkillsConfig no longer writes the profile's config/skills.json",
    );
    NodeAssert.match(
      sync,
      /antigravityUserSkillDirectories\(path, userGemini\)[\s\S]*entries\.push\(\{ path: directory \}\)/,
      "the profile's skills.json no longer lists the user's skill folders",
    );
    NodeAssert.match(
      read("Drivers/AntigravitySkills.ts"),
      /path\.join\(geminiHome, "config", "skills"\)/,
      "the user's skill folders no longer include ~/.gemini/config/skills",
    );
  },
);

NodeTest.test(
  "every Antigravity row gets a separate skill-read check of the user's global skill",
  () => {
    const path = globalSkillPath("/home/u");
    NodeAssert.equal(path, `/home/u/.gemini/config/skills/${SKILL_PROBE}/SKILL.md`);
    const probe = skillProbe(path, "---\nname: p\n---\n# Title\n## Non-negotiables\n## Later\n");
    NodeAssert.equal(probe.marker, "Non-negotiables");
    const rows = addSkillReads(
      [
        { instance: "codex", driver: "codex", check: "pong" },
        { instance: "antigravity", driver: "antigravity", check: "pong" },
        { instance: "agy2", driver: "antigravity", check: "pong", error: "not enabled" },
      ],
      probe,
    );
    NodeAssert.deepEqual(
      rows.map((r) => [r.instance, r.check, r.error]),
      [
        ["codex", "pong", undefined],
        ["antigravity", "pong", undefined],
        ["antigravity", "skill-read", undefined],
        ["agy2", "pong", "not enabled"],
        ["agy2", "skill-read", "not enabled"],
      ],
    );
    NodeAssert.ok(
      rows[2].prompt.includes(
        "read_file tool to read the file /home/u/.gemini/config/skills/poteto-mode/SKILL.md.",
      ),
    );
    const missing = addSkillReads(
      [{ instance: "a", driver: "antigravity" }],
      skillProbe(path, "# only\n"),
    );
    NodeAssert.match(missing[1].error, /has no "## " heading/);
  },
);

NodeTest.test("a skill read passes only on the file's heading, and a denial says so", async () => {
  const row = { check: "skill-read", expect: "Non-negotiables" };
  NodeAssert.equal(
    turnFailure(row, { status: "completed", reply: "## Non-negotiables" }),
    undefined,
  );
  NodeAssert.equal(
    turnFailure(row, { status: "completed", reply: "`non-negotiables`." }),
    undefined,
  );
  NodeAssert.equal(
    turnFailure(row, {
      status: "completed",
      reply:
        "Permission denied for read_file(/home/u/.agents/skills/poteto-mode/SKILL.md). Matches hardcoded system protection boundary rule.",
    }),
    "read_file denied: Permission denied for read_file(/home/u/.agents/skills/poteto-mode/SKILL.md). Matches hardcoded system protection boundary rule.",
  );
  NodeAssert.equal(
    turnFailure(row, { status: "completed", reply: "Principles" }),
    'expected "Non-negotiables", got "Principles"',
  );
  const rows = [
    { instance: "antigravity", check: "pong" },
    { ...row, instance: "antigravity" },
  ];
  await runTurns(rows, async (r) => ({
    code: 0,
    stdout: `${JSON.stringify({ status: "completed", reply: r.check === "pong" ? "pong" : "Permission denied for read_file(x)" })}\n`,
  }));
  NodeAssert.deepEqual(
    rows.map((r) => [r.check, r.pass]),
    [
      ["pong", true],
      ["skill-read", false],
    ],
  );
});

NodeTest.test("smoke reaches FeeLee through lim-builder with FeeLee's own install", () => {
  const feelee = hostEntry("FeeLee");
  NodeAssert.deepEqual(
    [feelee.via, feelee.t3, feelee.base, feelee.url],
    [
      "lim-builder",
      "~/feelee/service/t3code/prod/current/t3",
      "~/feelee/service/t3code/prod/data",
      "https://lim-builder.tailb30114.ts.net:8465",
    ],
  );
  NodeAssert.notEqual(feelee.project, hostEntry("lim-builder").project);
});

NodeTest.test("the table has one row per instance and escapes pipes", () => {
  const table = renderTable([
    {
      instance: "codex",
      driver: "codex",
      check: "pong",
      binaryPath: "/bin/codex",
      model: "m",
      signIn: "authenticated",
      status: "completed",
      pass: true,
      reply: "pong",
      threadId: "t1",
      archived: true,
    },
    {
      instance: "x",
      driver: "d",
      check: "skill-read",
      binaryPath: "(managed)",
      model: "m",
      error: "a | b",
      archived: false,
    },
  ]);
  NodeAssert.equal(
    table,
    [
      "| instance | driver | check | binaryPath | model | sign-in | status | result | reply or error | thread | archived |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| codex | codex | pong | /bin/codex | m | authenticated | completed | PASS | pong | t1 | yes |",
      "| x | d | skill-read | (managed) | m |  |  | FAIL | a \\| b |  | no |",
    ].join("\n"),
  );
});
