import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs, {
  constants,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { providerStatus } from "../src/events.ts";
import type { Run } from "../src/factory.ts";
import { readHostConfiguration } from "../src/host-configuration.ts";
import { observe, status } from "../src/status-command.ts";
import {
  hostStatus,
  writeStatus,
  type OwnerWaits,
  type PassHealth,
  type RunMark,
} from "../src/status.ts";
import { watch, watchUsage, type WatchPorts } from "../src/watch.ts";
import { renderFrame } from "../src/watch-frame.ts";
import { directory } from "./fakes.ts";

// The live view over a synthetic state directory written through the
// host's own status writer.
const now = new Date("2026-12-06T14:30:00.000Z");
const ago = (minutes: number) =>
  new Date(now.getTime() - minutes * 60_000).toISOString();
const widgets = "acme/widgets";
const gadgets = "acme/gadgets";
const clean: PassHealth = {
  failingSince: null,
  lastPublication: null,
  lastSettlement: null,
};

type World = {
  repositories?: [string, ...string[]];
  thresholds?: { drainThreshold: number; pauseThreshold: number };
  runs?: Partial<Run>[];
  pass?: Partial<Record<string, PassHealth>>;
  ownerWaits?: Partial<Record<string, OwnerWaits | null>>;
  readyQueue?: Partial<
    Record<string, { issue: number; readySince: string }[] | null>
  >;
  lastClaim?: Partial<Record<string, RunMark | null>>;
  usage?: Partial<Record<string, number | null>>;
  ownerHold?: Partial<Record<string, { since: string; used: number }>>;
  credentials?: "healthy" | "unhealthy";
  // The status file's additive fields left out, as before the live view.
  legacy?: boolean;
};

async function world(t: TestContext, options: World = {}) {
  const repositories = options.repositories ?? [widgets, gadgets];
  const root = directory(t);
  const path = join(root, "host.json");
  const state = join(root, "state");
  const config = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "fixtures/host-configuration/valid.json"),
      "utf8",
    ),
  );
  writeFileSync(
    path,
    JSON.stringify({
      ...config,
      repositories,
      usage: { ...config.usage, ...options.thresholds },
      stateDirectory: state,
      implement: { total: 3, perRepository: 2 },
    }),
  );
  const configuration = readHostConfiguration(path, () => {});
  const updatedAt = ago(0.5);
  const runs: Run[] = (options.runs ?? []).map((run) => ({
    repository: repositories[0],
    issue: 4,
    provider: "claude-code",
    model: "claude-opus-5-5",
    effort: "high",
    continuation: { attempt: 1 },
    startedAt: ago(42),
    log: "",
    exited: false,
    ended: null,
    ...run,
  }));
  const running = (provider: string) =>
    runs.filter((run) => run.provider === provider && !run.exited).length;
  const usage = { "claude-code": 64, codex: 30, ...options.usage };
  const reading = (provider: keyof typeof usage) =>
    usage[provider] === null
      ? null
      : { used: usage[provider]!, at: ago(3), reset: ago(-150) };
  const control = (provider: string) => ({
    hold: options.ownerHold?.[provider] ?? null,
    reserve: null,
  });
  const status = hostStatus(
    updatedAt,
    repositories.map((name) => ({
      name,
      paused: null,
      configuration: {
        state: "valid" as const,
        version: 3 as const,
        runKinds: ["implement" as const],
      },
      modelPolicy: { state: "absent" as const },
      pass: options.pass?.[name] ?? clean,
      ownerWaits: options.ownerWaits?.[name] ?? null,
      readyQueue:
        options.readyQueue && name in options.readyQueue
          ? options.readyQueue[name]!
          : [],
      lastClaim: options.lastClaim?.[name] ?? null,
    })),
    [],
    (["claude-code", "codex"] as const).map((provider) =>
      providerStatus(
        provider,
        updatedAt,
        reading(provider),
        null,
        control(provider),
        configuration.usage,
        running(provider),
        0,
        { cap: configuration.providers[provider]!.cap, retained: 0 },
      ),
    ),
    undefined,
    runs,
    configuration.implement,
    runs.map((run) => ({
      repository: run.repository,
      issue: run.issue,
      runKind: run.continuation.runKind ?? "implement",
      startedAt: run.startedAt,
      limitAt: new Date(Date.parse(run.startedAt) + 240 * 60_000).toISOString(),
      phase: run.exited ? "exited" : "running",
      resultPosted: false,
    })),
    {
      health: options.credentials ?? "healthy",
      observedAt: updatedAt,
      providers: {},
      runKinds: {} as never,
      problems:
        options.credentials === "unhealthy"
          ? ["claude-code login expires within 24 hours"]
          : [],
    },
    runs.map(({ repository, issue, startedAt, provider, model, effort }) => ({
      repository,
      issue,
      startedAt,
      provider,
      model,
      effort,
    })),
  );
  if (options.legacy) {
    delete status.runModels;
    for (const entry of status.repositories) {
      delete entry.readyQueue;
      delete entry.lastClaim;
    }
  }
  await writeStatus(join(state, "status.json"), status);
  writeFileSync(
    join(state, "usage.json"),
    JSON.stringify(
      Object.fromEntries(
        (["claude-code", "codex"] as const).map((provider) => [
          provider,
          {
            reading: reading(provider),
            hold: null,
            nextRead: null,
            failure: null,
          },
        ]),
      ),
    ),
  );
  writeFileSync(
    join(state, "owner.json"),
    JSON.stringify({
      providers: Object.fromEntries(
        ["claude-code", "codex"].map((provider) => [
          provider,
          { ...control(provider), draining: false },
        ]),
      ),
      applied: [],
    }),
  );
  // Observation times come from the files' modification times.
  for (const file of readdirSync(state))
    utimesSync(join(state, file), new Date(updatedAt), new Date(updatedAt));
  return { path, state, configuration };
}

// Terminal escape sequences, built from the escape character.
const esc = "\u001b";
const escapes = new RegExp(`${esc}\\[[0-9;?]*[A-Za-z]`, "g");

async function frame(
  setup: Awaited<ReturnType<typeof world>>,
  { width = 80, colour = false, at = now } = {},
) {
  const observed = await observe(setup.configuration, { now: () => at });
  return renderFrame(observed, {
    now: at,
    width,
    colour,
    pollSeconds: setup.configuration.pollSeconds,
  });
}

// The lines of a section, from its title to the next blank line.
function sectionOf(text: string, title: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(title));
  assert.ok(start >= 0, `no ${title} section in\n${text}`);
  const end = lines.indexOf("", start);
  return lines.slice(start, end === -1 ? undefined : end);
}

// Terminal cells a line takes: a character with emoji presentation, such as
// U+23F0, fills two.
const cellsOf = (line: string) =>
  [...line].length + (line.match(/\p{Emoji_Presentation}/gu)?.length ?? 0);

function assertFits(text: string, width: number) {
  for (const line of text.replace(escapes, "").split("\n"))
    assert.ok(
      cellsOf(line) <= width,
      `line wider than ${width}: ${JSON.stringify(line)}`,
    );
}

const busy: World = {
  runs: [
    { issue: 4, startedAt: ago(42) },
    {
      issue: 7,
      startedAt: ago(250),
      continuation: { attempt: 1, runKind: "review" },
    },
    {
      repository: gadgets,
      issue: 9,
      provider: "codex",
      model: "gpt-5.5",
      effort: "xhigh",
      startedAt: ago(95),
    },
  ],
  readyQueue: {
    [widgets]: [
      { issue: 12, readySince: ago(192) },
      { issue: 15, readySince: ago(20) },
    ],
  },
  lastClaim: { [widgets]: { at: ago(42), issue: 4, runKind: "implement" } },
  pass: {
    [widgets]: {
      ...clean,
      lastPublication: { at: ago(12), issue: 3, runKind: "review" },
      lastSettlement: { at: ago(11), issue: 3, runKind: "review" },
    },
    [gadgets]: {
      failingSince: ago(35),
      failure: "acme/gadgets#10 launch failed, so acme/gadgets waits",
      lastPublication: null,
      lastSettlement: null,
    },
  },
  ownerWaits: {
    [widgets]: {
      label: "state:owner",
      issues: [
        {
          number: 6,
          title: "Choose the export format",
          url: "https://github.com/acme/widgets/issues/6",
        },
      ],
    },
  },
  usage: { codex: 93 },
  ownerHold: { codex: { since: ago(70), used: 93 } },
};

test("the view shows running work, the ready queue, providers, activity and problems at 80 and 120 columns", async (t) => {
  const setup = await world(t, busy);
  for (const width of [80, 120])
    for (const colour of [false, true]) {
      const text = await frame(setup, { width, colour });
      assertFits(text, width);
      const plain = text.replace(escapes, "");
      assert.match(
        plain.split("\n")[0]!,
        /observed 14:29Z · 30s old · every 5m/,
      );
      const running = sectionOf(plain, "RUNNING");
      assert.match(running[0]!, /^RUNNING {2}3 /);
      assert.equal(running[1], `  ${widgets}`);
      assert.match(
        running[2]!,
        /▲ review +#7 +claude-code\/claude-opus-5-5@high +▕█{8}▏ 4h10m OVERDUE$/,
      );
      assert.match(
        running[3]!,
        /● implement #4 +claude-code\/claude-opus-5-5@high .*42m of 4h$/,
      );
      assert.equal(running[4], `  ${gadgets}`);
      assert.match(running[5]!, /● implement #9 +codex\/gpt-5.5@xhigh .*1h35m/);
      const queue = sectionOf(plain, "READY QUEUE");
      assert.match(queue[0]!, /^READY QUEUE {2}2 /);
      assert.match(
        queue[1]!,
        /acme\/widgets +■■ 2 ready now · oldest #12 waiting 3h12m$/,
      );
      assert.match(queue[2]!, /acme\/gadgets +0 ready now$/);
      assert.match(
        queue[3]!,
        /implement cap {2}host 2\/3 in use · 2 per repository/,
      );
      const providers = sectionOf(plain, "PROVIDERS");
      assert.match(
        providers[1]!,
        /claude-code +●● 2\/2 running +▕█+░+┃┃▏ 64% used · resets 17:00Z/,
      );
      assert.match(providers[2]!, /thresholds drain 90% · pause 95%/);
      assert.match(providers[3]!, /■ at its cap of 2 · new claims wait/);
      assert.match(providers[4]!, /codex +● 1\/1 running +▕█+┃┃▏ 93% used/);
      assert.match(
        providers.join("\n"),
        /✕ owner hold since 13:20Z at 93% · needs an owner resume/,
      );
      const activity = sectionOf(plain, "RECENT ACTIVITY");
      assert.match(
        activity[1]!,
        /acme\/widgets +claimed +#4 +implement 13:48Z · 42m ago/,
      );
      assert.match(activity[2]!, /published #3 +review +14:18Z · 12m ago/);
      assert.match(activity[3]!, /settled +#3 +review +14:19Z · 11m ago/);
      assert.match(activity[4]!, /acme\/gadgets +claimed +none/);
      assert.match(activity[5]!, /published none/);
      const problems = sectionOf(plain, "PROBLEMS");
      assert.match(problems[0]!, /^PROBLEMS {2}4 /);
      const listed = problems.join("\n");
      assert.match(
        listed,
        /✕ acme\/gadgets pass failing since 13:55Z \(35m\)\n +acme\/gadgets#10 launch failed/,
      );
      assert.match(listed, /▲ acme\/widgets#7 review overdue by 10m/);
      assert.match(
        listed,
        /\? acme\/widgets#6 waits on the owner\n +Choose the export format\n +https:\/\/github.com\/acme\/widgets\/issues\/6/,
      );
      assert.match(listed, /\? codex waits on the owner's resume/);
    }
});

test("colour marks state on top of the same words and glyphs", async (t) => {
  const setup = await world(t, busy);
  const coloured = await frame(setup, { colour: true });
  const plain = await frame(setup);
  assert.ok(coloured.includes(`${esc}[31;1mOVERDUE`));
  assert.ok(coloured.includes(`${esc}[33;1m┃`));
  assert.ok(!plain.includes(esc));
  assert.deepEqual(
    coloured
      .replace(escapes, "")
      .split("\n")
      .map((line) => line.trimEnd()),
    plain.split("\n"),
  );
});

test("problems say none only when every fact is known and clean", async (t) => {
  const none = /^PROBLEMS {2}0 ─+\n {2}✓ none$/m;
  assert.match(await frame(await world(t)), none);
  const cases: [World, RegExp][] = [
    [{ pass: busy.pass }, /✕ acme\/gadgets pass failing/],
    [{ ownerWaits: busy.ownerWaits }, /\? acme\/widgets#6 waits on the owner/],
    [
      { runs: [{ startedAt: ago(241) }] },
      /▲ acme\/widgets#4 implement overdue by 1m/,
    ],
    [
      { credentials: "unhealthy" },
      /✕ credentials unhealthy\n +claude-code login expires within 24 hours/,
    ],
    [
      { legacy: true },
      /! unavailable: status.json: the status file predates the ready queue/,
    ],
  ];
  for (const [options, problem] of cases) {
    const text = await frame(await world(t, options));
    assert.doesNotMatch(text, none);
    assert.match(sectionOf(text, "PROBLEMS").join("\n"), problem);
  }
  // Usage the reader still reports but cannot use, and usage no observation
  // establishes, are problems too.
  const expired = await frame(await world(t), {
    at: new Date(now.getTime() + 2 * 3600_000),
  });
  assert.match(expired, /claude-code .* usage unknown/);
  assert.doesNotMatch(expired, none);
  assert.match(
    sectionOf(expired, "PROBLEMS").join("\n"),
    /! reader problem: usage.json: cached usage expired\n +provider usage \(claude-code, codex\)/,
  );
  const unknown = await frame(await world(t, { usage: { codex: null } }));
  assert.doesNotMatch(unknown, none);
  assert.match(
    sectionOf(unknown, "PROBLEMS").join("\n"),
    /! unknown: no observation records it\n +provider usage \(codex\)/,
  );
  const unread = await world(t);
  writeFileSync(
    join(unread.state, "usage.json"),
    JSON.stringify({ "claude-code": { reading: "damaged", hold: null } }),
  );
  const text = await frame(unread);
  assert.match(
    sectionOf(text, "PROBLEMS").join("\n"),
    /! unavailable: usage.json: missing or inconsistent provider usage\n +provider usage \(claude-code\)/,
  );
  assert.doesNotMatch(text, none);
});

test("a missing, unreadable or legacy status file renders its facts unavailable, never zero or none", async (t) => {
  const missing = await world(t, busy);
  rmSync(join(missing.state, "status.json"));
  const unreadable = await world(t, busy);
  writeFileSync(join(unreadable.state, "status.json"), "{");
  for (const [setup, problem] of [
    [missing, "missing record"],
    [unreadable, "unreadable record"],
  ] as const) {
    const text = await frame(setup);
    assertFits(text, 80);
    assert.match(
      text.split("\n")[0]!,
      new RegExp(`status unavailable: ${problem}`),
    );
    assert.deepEqual(sectionOf(text, "RUNNING").slice(1), [
      `  ? unavailable: ${problem}`,
    ]);
    for (const line of sectionOf(text, "READY QUEUE").slice(1, 3))
      assert.match(line, new RegExp(`unavailable: ${problem}$`));
    for (const line of sectionOf(text, "RECENT ACTIVITY").slice(1))
      assert.match(line, new RegExp(`unavailable: ${problem}$`));
    assert.doesNotMatch(text, /0 ready|none|idle/);
  }
  const legacy = await frame(await world(t, { ...busy, legacy: true }));
  assertFits(legacy, 80);
  assert.match(legacy, /#4 +model unavailable/);
  for (const line of sectionOf(legacy, "READY QUEUE").slice(1, 3))
    assert.match(
      line,
      /unavailable: the status file predates the ready queue$/,
    );
  assert.match(sectionOf(legacy, "READY QUEUE")[0]!, /^READY QUEUE ─/);
  for (const line of sectionOf(legacy, "RECENT ACTIVITY").filter((line) =>
    line.includes("claimed"),
  ))
    assert.match(line, /claimed +unavailable: the status file predates the la/);
  assert.doesNotMatch(legacy, /0 ready|claimed +none/);
  // The facts the file did record still show.
  assert.match(legacy, /published #3 +review/);
});

// The command over a fake terminal: each sleep runs `between` and resolves,
// until `refreshes` sleeps have passed and the interrupt arrives.
async function run(
  setup: Awaited<ReturnType<typeof world>>,
  {
    refreshes = 2,
    isTTY = false,
    env = {},
    between = () => {},
    args = [setup.path],
    rows = 200,
    columns = 100,
  }: {
    refreshes?: number;
    isTTY?: boolean;
    env?: WatchPorts["env"];
    between?: (sleep: number) => void;
    args?: string[];
    rows?: number;
    columns?: number;
  } = {},
) {
  const interrupt = new AbortController();
  const output: string[] = [];
  const errors: string[] = [];
  const sleeps: number[] = [];
  let clock = now.getTime();
  const code = await watch(args, {
    now: () => new Date(clock),
    write: (text) => output.push(text),
    error: (line) => errors.push(line),
    async sleep(milliseconds, signal) {
      assert.equal(signal, interrupt.signal);
      sleeps.push(milliseconds);
      clock += milliseconds;
      between(sleeps.length);
      if (sleeps.length >= refreshes) interrupt.abort();
    },
    interrupt: interrupt.signal,
    terminal: { isTTY, columns: () => columns, rows: () => rows },
    env,
  });
  return { code, output, errors, sleeps };
}

test("watch re-reads the observation once per pollSeconds until interrupted", async (t) => {
  const setup = await world(t, { runs: [{ issue: 4, startedAt: ago(42) }] });
  const result = await run(setup, {
    refreshes: 3,
    // The host's next pass settles the run.
    between: (sleep) => {
      if (sleep === 1) {
        const path = join(setup.state, "status.json");
        const status = JSON.parse(readFileSync(path, "utf8"));
        status.updatedAt = new Date(now.getTime() + 300_000).toISOString();
        status.unresolvedRuns = [];
        status.runModels = [];
        writeFileSync(path, JSON.stringify(status));
      }
    },
  });
  assert.equal(result.code, 0, result.errors.join("\n"));
  assert.deepEqual(result.sleeps, [300_000, 300_000, 300_000]);
  assert.equal(result.output.length, 3);
  assert.match(result.output[0]!, /● implement #4 .* 42m of 4h/);
  assert.match(result.output[1]!, /observed 14:35Z · 0s old/);
  assert.match(sectionOf(result.output[1]!, "RUNNING").join("\n"), /idle/);
  assert.match(result.output[2]!, /observed 14:35Z · 5m old/);
});

test("outside a terminal each refresh appends one complete plain frame", async (t) => {
  const setup = await world(t, busy);
  for (const env of [{}, { NO_COLOR: "1" }, { TERM: "dumb" }]) {
    const { code, output } = await run(setup, { env });
    assert.equal(code, 0);
    assert.equal(output.length, 2);
    for (const text of output) {
      assert.ok(!text.includes(esc));
      assert.match(text, /^SCRIPTORIUM live factory/);
      assert.match(text, /Ctrl-C quits\n\n$/);
      assertFits(text, 80);
    }
  }
  // A dumb terminal cannot redraw in place either.
  const dumb = await run(setup, { isTTY: true, env: { TERM: "dumb" } });
  assert.ok(!dumb.output.join("").includes(esc));
});

test(
  "SIGINT drains a backpressured plain frame before watch exits",
  { timeout: 10_000 },
  async (t) => {
    const issues = Array.from({ length: 6_000 }, (_, index) => {
      const number = index + 1;
      return {
        number,
        title: `Choose the export format for issue ${number}`,
        url: `https://github.com/${widgets}/issues/${number}`,
      };
    });
    const setup = await world(t, {
      ownerWaits: { [widgets]: { label: "state:owner", issues } },
    });
    const child = childProcess.spawn(
      process.execPath,
      [join(import.meta.dirname, "../src/main.ts"), "watch", setup.path],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    t.after(() => child.kill("SIGKILL"));
    const exited = once(child, "exit");
    const closed = once(child, "close");
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      errors += chunk;
    });
    const started = await Promise.race([
      once(child.stdout, "readable").then(() => true),
      exited.then(() => false),
    ]);
    assert.ok(started, errors);
    assert.equal(child.kill("SIGINT"), true);
    // Give the interrupt a chance to end the process while the pipe stays full.
    await Promise.race([exited, sleep(100)]);
    let output = "";
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) output += chunk;
    assert.deepEqual(await closed, [0, null], errors);
    assert.equal(output.match(/ waits on the owner/g)?.length, issues.length);
    assert.ok(output.includes(issues.at(-1)!.url));
    assert.match(
      output.slice(-100),
      /\n\nread-only · rendered .* · Ctrl-C quits\n\n$/,
    );
  },
);

test("in a terminal each refresh redraws in place and an interrupt restores the screen", async (t) => {
  const setup = await world(t, busy);
  const { code, output } = await run(setup, { isTTY: true });
  assert.equal(code, 0);
  assert.equal(output[0], "\x1b[?1049h\x1b[?25l");
  assert.equal(output.at(-1), "\x1b[?25h\x1b[?1049l");
  const frames = output.slice(1, -1);
  assert.equal(frames.length, 2);
  for (const text of frames) {
    assert.ok(text.startsWith(`${esc}[H`));
    assert.ok(text.endsWith(`${esc}[K${esc}[J`));
    assert.ok(text.includes(`${esc}[31;1mOVERDUE`));
    assertFits(text, 100);
  }
});

test("with NO_COLOR a terminal receives plain frames without a single escape sequence, sized to its window", async (t) => {
  const setup = await world(t, busy);
  const { code, output } = await run(setup, {
    isTTY: true,
    rows: 24,
    env: { NO_COLOR: "1" },
  });
  assert.equal(code, 0);
  // The raw output: no alternate screen, cursor control, erase or colour.
  assert.ok(!output.join("").includes(esc));
  // Each frame ends at the cursor; a blank line separates it from the next,
  // and the shell's prompt starts on a line of its own after the last.
  assert.equal(output.length, 3);
  assert.equal(output[2], "\n");
  for (const [index, text] of output.slice(0, 2).entries()) {
    const frame = index ? text.replace(/^\n\n/, "") : text;
    assert.match(frame, /^SCRIPTORIUM live factory/);
    assert.doesNotMatch(frame, /\n$/);
    assertFits(frame, 100);
    // The frame fits the window, cursor line included.
    assert.ok(frame.split("\n").length <= 24);
    assert.match(frame, /PROBLEMS {2}4/);
    assert.match(frame, /https:\/\/github.com\/acme\/widgets\/issues\/6/);
  }
});

test("with NO_COLOR an 80 by 24 terminal shows the same facts as in colour", async (t) => {
  const setup = await world(t, busy);
  const coloured = await screen(setup, 80, 24);
  const { output } = await run(setup, {
    isTTY: true,
    rows: 24,
    columns: 80,
    refreshes: 1,
    env: { NO_COLOR: "1" },
  });
  assert.deepEqual(
    output[0]!.split("\n"),
    coloured.split("\n").map((line) => line.trimEnd()),
  );
  assert.match(
    output[0]!,
    /codex +● 1\/1 full +▕█+┃┃▏ 93% used.*\n.*✕ owner hold 13:20Z at 93%.*■ usage hold 93%/,
  );
});

// One redrawn frame of `setup` in a terminal of `columns` by `rows`.
async function screen(
  setup: Awaited<ReturnType<typeof world>>,
  columns: number,
  rows: number,
) {
  const interrupt = new AbortController();
  const output: string[] = [];
  await watch([setup.path], {
    now: () => now,
    write: (text) => output.push(text),
    error: () => {},
    async sleep() {
      interrupt.abort();
    },
    interrupt: interrupt.signal,
    terminal: { isTTY: true, columns: () => columns, rows: () => rows },
    env: {},
  });
  return output[1]!.replace(escapes, "");
}

const titles = [
  "RUNNING",
  "READY QUEUE",
  "PROVIDERS",
  "RECENT ACTIVITY",
  "PROBLEMS",
];

test("an 80 by 24 terminal shows every section and its count in the busy frame", async (t) => {
  const setup = await world(t, busy);
  const text = await screen(setup, 80, 24);
  const lines = text.split("\n");
  assert.ok(lines.length <= 24, text);
  assertFits(text, 80);
  for (const title of titles)
    assert.ok(
      lines.some((line) => line.startsWith(title)),
      `${title} in\n${text}`,
    );
  assert.match(
    text,
    /▲ review +#7 +claude-code\/claude-opus-5-5@high .*OVERDUE/,
  );
  assert.match(text, /acme\/widgets +■■ 2 ready now · oldest #12/);
  assert.match(text, /claude-code +●● 2\/2 full/);
  assert.match(text, /✕ owner hold 13:20Z at 93% \(resume\)/);
  assert.match(
    text,
    /acme\/widgets +claimed +#4 +implement +13:48Z[^\n]*\n +published +#3 +review +14:18Z[^\n]*\n +settled +#3 +review +14:19Z/,
  );
  assert.match(
    text,
    /READY QUEUE {2}2 {2}implement cap host 2\/3 in use · 2 per repository ─/,
  );
  assert.match(
    text,
    /✕ acme\/gadgets pass failing since 13:55Z \(35m\)\n +acme\/gadgets#10 launch failed/,
  );
  assert.match(
    text,
    /\? owner wait https:\/\/github.com\/acme\/widgets\/issues\/6 · Choose the export for…/,
  );
  // A roomy terminal keeps the full layout.
  const roomy = await screen(setup, 80, 60);
  assert.match(roomy, /thresholds drain 90% · pause 95%/);
  assert.match(roomy, /Ctrl-C quits/);
});

test("a shorter terminal keeps every section's title and signals omitted problem details", async (t) => {
  const setup = await world(t, busy);
  const observed = await observe(setup.configuration, { now: () => now });
  const text = renderFrame(observed, {
    now,
    width: 80,
    height: 18,
    colour: false,
    pollSeconds: 300,
  });
  const lines = text.split("\n");
  assert.equal(lines.length, 18);
  for (const title of titles)
    assert.ok(lines.some((line) => line.startsWith(title)));
  assert.match(text, /^PROBLEMS {2}4 \(\+5 more\)/m);
  assert.match(text, /codex +● 1\/1 full .*93% used/);
  assert.match(text, /acme\/widgets +claimed +#4 +implement +13:48Z/);
});

test("a terminal too small even for that keeps the frame's top and says what it cut", async (t) => {
  const lines = (await screen(await world(t, busy), 80, 5)).split("\n");
  assert.equal(lines.length, 5);
  assert.match(lines[0]!, /SCRIPTORIUM/);
  assert.match(lines[4]!, /^… \d+ more lines; enlarge the terminal/);
});

test("recorded text shows as printable characters, never as terminal control", async (t) => {
  const setup = await world(t, {
    ...busy,
    ownerWaits: {
      [widgets]: {
        label: "state:owner",
        issues: [
          {
            number: 6,
            title: `Choose${esc}[2J${esc}]0;owned\u0007 the format\u202e`,
            url: "https://github.com/acme/widgets/issues/6",
          },
        ],
      },
    },
    pass: {
      [gadgets]: {
        failingSince: ago(35),
        failure: `launch failed${esc}[31m\r\u0085 again`,
        lastPublication: null,
        lastSettlement: null,
      },
    },
  });
  // Control characters, C1 controls and bidirectional overrides, beside the
  // line breaks the frame itself uses.
  const controls = (text: string) =>
    [...text].filter((character) => {
      const code = character.codePointAt(0)!;
      return (
        (code < 0x20 && code !== 0x0a) ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x202e
      );
    });
  const plain = await frame(setup);
  assert.deepEqual(controls(plain), []);
  assert.match(plain, /Choose␛\[2J␛\]0;owned␇ the format�/);
  assert.match(plain, /launch failed␛\[31m � again/);
  assertFits(plain, 80);
  // In colour and on a terminal, the only escapes are the view's own.
  const own = new RegExp(`${esc}\\[(?:[0-9;]*m|H|K|J|\\?(?:1049|25)[hl])`, "g");
  const coloured = await frame(setup, { colour: true });
  assert.deepEqual(controls(coloured.replace(own, "")), []);
  const { output } = await run(setup, { isTTY: true });
  assert.deepEqual(controls(output.join("").replace(own, "")), []);
});

test("a resize redraws the last observation at the current time without reading it again", async (t) => {
  const setup = await world(t, busy);
  const interrupt = new AbortController();
  const output: string[] = [];
  let columns = 120;
  let clock = now.getTime();
  let resize = () => {};
  await watch([setup.path], {
    now: () => new Date(clock),
    write: (text) => output.push(text),
    error: () => {},
    async sleep() {
      rmSync(join(setup.state, "status.json"));
      columns = 80;
      clock += 60_000;
      resize();
      interrupt.abort();
    },
    interrupt: interrupt.signal,
    terminal: {
      isTTY: true,
      columns: () => columns,
      onResize(listener) {
        resize = listener;
        return () => (resize = () => {});
      },
    },
    env: {},
  });
  const [wide, narrow] = output
    .slice(1, 3)
    .map((text) => text.replace(escapes, ""));
  assertFits(wide!, 120);
  assertFits(narrow!, 80);
  assert.ok(wide!.split("\n").some((line) => [...line].length > 80));
  assert.match(narrow!, /OVERDUE/);
  // The same observation, a minute older.
  assert.match(wide!, /30s old/);
  assert.match(narrow!, /observed 14:29Z · 1m old/);
  assert.match(narrow!, /4h11m OVERDUE/);
  assert.match(narrow!, /rendered 14:31:00Z/);
});

test("watch takes exactly one host configuration and refuses others like status", async (t) => {
  const setup = await world(t);
  for (const args of [
    [],
    [setup.path, "--json"],
    ["--json"],
    [setup.path, setup.path],
  ]) {
    const { code, errors, output } = await run(setup, { args });
    assert.equal(code, 2);
    assert.deepEqual(errors, [`Usage: ${watchUsage}`]);
    assert.deepEqual(output, []);
  }
  const broken = await run(setup, { args: [join(setup.state, "absent.json")] });
  assert.equal(broken.code, 1);
  assert.equal(broken.output.length, 0);
});

// Every way the process could write a file, reach the network or start a
// provider CLI, which the live usage readers use, replaced by a port that
// records the attempt and fails. Source modules see the replacements through
// their named imports once the built-in exports are synced.
function forbidSideEffects(t: TestContext) {
  const attempts: string[] = [];
  const forbid = (
    name: string,
    target: object,
    methods: string[],
    allowed: (args: unknown[]) => boolean = () => false,
  ) => {
    for (const method of methods) {
      const original = (target as Record<string, unknown>)[method];
      if (typeof original !== "function") continue;
      t.mock.method(
        target as never,
        method as never,
        ((...args: unknown[]) => {
          if (allowed(args))
            return (original as (...args: unknown[]) => unknown).apply(
              target,
              args,
            );
          attempts.push(`${name}.${method}`);
          throw new Error(`the view called ${name}.${method}`);
        }) as never,
      );
    }
  };
  const writes = [
    "appendFile",
    "chmod",
    "chown",
    "copyFile",
    "cp",
    "link",
    "mkdir",
    "mkdtemp",
    "rename",
    "rm",
    "rmdir",
    "symlink",
    "truncate",
    "unlink",
    "utimes",
    "writeFile",
  ];
  const opensForReading = ([, flags]: unknown[]) =>
    flags === undefined || flags === "r" || flags === constants.O_RDONLY;
  forbid("fs", fs, [
    ...writes,
    ...writes.map((method) => `${method}Sync`),
    "createWriteStream",
    "write",
    "writeSync",
  ]);
  forbid("fs", fs, ["open", "openSync"], opensForReading);
  forbid("fs/promises", fsPromises, writes);
  forbid("fs/promises", fsPromises, ["open"], opensForReading);
  forbid("child_process", childProcess, [
    "exec",
    "execFile",
    "execFileSync",
    "execSync",
    "fork",
    "spawn",
    "spawnSync",
  ]);
  forbid("http", http, ["get", "request"]);
  forbid("https", https, ["get", "request"]);
  forbid("net", net, ["connect", "createConnection"]);
  forbid("globalThis", globalThis, ["fetch"]);
  syncBuiltinESMExports();
  return {
    attempts,
    restore() {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

test("the view renders and refreshes without attempting a write, network, provider or usage call", async (t) => {
  const setup = await world(t, busy);
  const files = () =>
    readdirSync(setup.state).map((file) => {
      const path = join(setup.state, file);
      return [file, readFileSync(path, "utf8"), statSync(path).mtimeMs];
    });
  const before = files();
  const { attempts, restore } = forbidSideEffects(t);
  try {
    // The ports catch a named import, as the source modules use, and a call.
    assert.throws(() => writeFileSync(join(setup.state, "probe"), ""));
    await assert.rejects(async () => fetch("https://example.invalid"));
    assert.deepEqual(attempts, ["fs.writeFileSync", "globalThis.fetch"]);
    attempts.length = 0;
    for (const terminal of [false, true]) {
      const { code, output, errors } = await run(setup, {
        refreshes: 3,
        isTTY: terminal,
      });
      assert.equal(code, 0, errors.join("\n"));
      assert.match(output.join(""), /93% used/);
    }
  } finally {
    restore();
  }
  assert.deepEqual(attempts, []);
  assert.deepEqual(files(), before);
});

test("status and status --json print the same bytes with or without the view's additive fields", async (t) => {
  const print = async (path: string, args: string[]) => {
    const output: string[] = [];
    const code = await status([path, ...args], {
      now: () => now,
      print: (line) => output.push(line),
      error: (line) => output.push(`error: ${line}`),
    });
    assert.equal(code, 0, output.join("\n"));
    return output.join("\n");
  };
  const additive = await world(t, busy);
  const legacy = await world(t, { ...busy, legacy: true });
  const recorded = JSON.parse(
    readFileSync(join(additive.state, "status.json"), "utf8"),
  );
  assert.ok(recorded.runModels.length === 3);
  assert.ok(
    recorded.repositories.every(
      (entry: object) => "readyQueue" in entry && "lastClaim" in entry,
    ),
  );
  for (const args of [[], ["--json"]]) {
    const [withFields, without] = [
      await print(additive.path, args),
      await print(legacy.path, args),
    ];
    // Only the state directory's own path differs between the two worlds.
    assert.equal(
      withFields.replaceAll(additive.state, "<state>"),
      without.replaceAll(legacy.state, "<state>"),
    );
    assert.doesNotMatch(withFields, /readyQueue|lastClaim|runModels/);
  }
});

test("an 80 by 24 terminal keeps provider holds and recent activity with eight waits across two repositories", async (t) => {
  const setup = await world(t, {
    ...busy,
    ownerWaits: Object.fromEntries(
      [widgets, gadgets].map((repository, group) => [
        repository,
        {
          label: "state:owner",
          issues: Array.from({ length: 4 }, (_, index) => {
            const number = 20 + group * 4 + index;
            return {
              number,
              title: `Decide question ${number}`,
              url: `https://github.com/${repository}/issues/${number}`,
            };
          }),
        },
      ]),
    ),
  });
  const text = await screen(setup, 80, 24);
  assert.ok(text.split("\n").length <= 24, text);
  assertFits(text, 80);
  const providers = text.slice(
    text.indexOf("PROVIDERS"),
    text.indexOf("RECENT ACTIVITY"),
  );
  assert.match(providers, /codex +● 1\/1 full .*93% used/);
  assert.match(providers, /owner hold.*13:20Z.*93%/);
  assert.match(providers, /usage hold.*93%.*until 17:00Z/);
  const activity = text.slice(
    text.indexOf("RECENT ACTIVITY"),
    text.indexOf("PROBLEMS"),
  );
  assert.match(
    activity,
    /acme\/widgets +claimed +#4 +implement +13:48Z[^\n]*\n +published +#3 +review +14:18Z[^\n]*\n +settled +#3 +review +14:19Z/,
  );
  assert.match(activity, /^RECENT ACTIVITY {2}3 /m);
  assert.match(
    activity,
    /acme\/gadgets +claimed +none\n +published +none\n +settled +none/,
  );
  assert.match(text, /^PROBLEMS {2}11 \(\+8 more\)/m);
  assert.match(text, /https:\/\/github.com\/acme\/widgets\/issues\/20/);
  const { output } = await run(setup, {
    isTTY: true,
    rows: 24,
    columns: 80,
    refreshes: 1,
    env: { NO_COLOR: "1" },
  });
  assert.equal(
    output[0],
    text
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n"),
  );
});

test("an 80 by 24 terminal keeps runs, queue, provider holds and activity with real repository names", async (t) => {
  const scriptorium = "lutzseverino/scriptorium";
  const homelab = "lutzseverino/homelab";
  for (const waitsPerRepository of [1, 4])
    await t.test(`${waitsPerRepository} waits per repository`, async (t) => {
      const waits = [scriptorium, homelab].map((repository, group) => ({
        repository,
        issues: Array.from({ length: waitsPerRepository }, (_, index) => {
          const number = 20 + group * 4 + index;
          return {
            number,
            title: `Decide question ${number}`,
            url: `https://github.com/${repository}/issues/${number}`,
          };
        }),
      }));
      const setup = await world(t, {
        ...busy,
        repositories: [scriptorium, homelab],
        runs: busy.runs!.map((run) =>
          run.repository === gadgets ? { ...run, repository: homelab } : run,
        ),
        pass: {
          [scriptorium]: busy.pass![widgets]!,
          [homelab]: {
            ...busy.pass![gadgets]!,
            failure:
              waitsPerRepository === 4
                ? `${homelab}#10 launch failed, so ${homelab} waits for the next pass: sandbox exited`
                : busy.pass![gadgets]!.failure,
          },
        },
        readyQueue: { [scriptorium]: busy.readyQueue![widgets]! },
        lastClaim: { [scriptorium]: busy.lastClaim![widgets]! },
        ownerWaits: Object.fromEntries(
          waits.map(({ repository, issues }) => [
            repository,
            { label: "state:owner", issues },
          ]),
        ),
      });
      const text = await screen(setup, 80, 24);
      assert.ok(text.split("\n").length <= 24, text);
      assertFits(text, 80);
      assert.match(
        text,
        /▲ review +#7 .*OVERDUE\n.*● implement #4 .*\n.*#9 +codex/,
      );
      assert.match(
        text,
        /lutzseverino\/scriptorium +■■ 2 ready now · oldest #12/,
      );
      const providers = text.slice(
        text.indexOf("PROVIDERS"),
        text.indexOf("RECENT ACTIVITY"),
      );
      assert.match(providers, /codex +● 1\/1 full .*93% used/);
      assert.match(providers, /owner hold.*13:20Z.*93%/);
      assert.match(providers, /usage hold.*93%.*until 17:00Z/);
      const activity = text.slice(
        text.indexOf("RECENT ACTIVITY"),
        text.indexOf("PROBLEMS"),
      );
      assert.match(activity, /^RECENT ACTIVITY {2}3 /m);
      assert.match(
        activity,
        /lutzseverino\/scriptorium +claimed +#4 +implement +13:48Z[^\n]*\n +published +#3 +review +14:18Z[^\n]*\n +settled +#3 +review +14:19Z/,
      );
      assert.match(
        activity,
        /lutzseverino\/homelab +claimed +none\n +published +none\n +settled +none/,
      );
      assert.match(
        text,
        new RegExp(`^PROBLEMS {2}${3 + waitsPerRepository * 2} `, "m"),
      );
      assert.match(text, /launch failed/);
      if (waitsPerRepository === 4) assert.match(text, /sandbox exited/);
      assert.match(text, new RegExp(`\\(\\+${waitsPerRepository * 2} more\\)`));
      const { output } = await run(setup, {
        isTTY: true,
        rows: 24,
        columns: 80,
        refreshes: 1,
        env: { NO_COLOR: "1" },
      });
      assert.ok(!output[0]!.includes(esc));
      assert.equal(
        output[0],
        text
          .split("\n")
          .map((line) => line.trimEnd())
          .join("\n"),
      );
    });
});

// A short frame spends one row on each heading before any detail, and
// reports how many detail rows each section omitted.
function assertCountedSections(
  text: string,
  expected: [count: number, visible: number, omitted: number][],
) {
  const lines = text.split("\n");
  assert.ok(lines.length <= 24, text);
  assertFits(text, 80);
  const starts = titles.map((title) =>
    lines.findIndex((line) => line.startsWith(title)),
  );
  for (const [index, [count, visible, omitted]] of expected.entries()) {
    const start = starts[index]!;
    assert.ok(start >= 0, text);
    const heading = lines[start]!.split(" ─")[0];
    assert.match(heading!, new RegExp(`^${titles[index]} {2}${count}(?: |$)`));
    assert.equal(
      Number(heading!.match(/\(\+(\d+) more\)/)?.[1] ?? 0),
      omitted,
      text,
    );
    assert.equal(
      (starts[index + 1] ?? lines.length) - start - 1,
      visible,
      text,
    );
  }
}

test("the 80-column matrix keeps counts and prioritizes unwrapped live details at 24 rows", async (t) => {
  const scriptorium = "lutzseverino/scriptorium";
  const homelab = "lutzseverino/homelab";
  const repositories = [scriptorium, homelab] as const;
  const counts = [0, 1, 2, 3, 4];
  const causes = [
    "sandbox exited",
    "The factory's account could not be read",
    "forbidden (HTTP 403)",
  ];
  for (const failed of repositories)
    for (const cause of causes)
      for (const first of counts)
        for (const second of counts)
          await t.test(
            `${failed}, ${cause}, waits ${first}+${second}`,
            async (t) => {
              const ownerWaits = Object.fromEntries(
                repositories.map((repository, group) => [
                  repository,
                  {
                    label: "state:owner",
                    issues: Array.from(
                      { length: group === 0 ? first : second },
                      (_, index) => {
                        const number = 20 + group * 4 + index;
                        return {
                          number,
                          title: `Decide question ${number} about the pending export format`,
                          url: `https://github.com/${repository}/issues/${number}`,
                        };
                      },
                    ),
                  },
                ]),
              );
              const pass = {
                [scriptorium]: { ...busy.pass![widgets]! },
                [homelab]: { ...clean },
              };
              Object.assign(pass[failed]!, {
                failingSince: ago(35),
                failure: `${failed}#10 claim failed, so ${failed} waits for the next pass: ${cause}`,
              });
              const setup = await world(t, {
                ...busy,
                repositories: [...repositories],
                runs: busy.runs!.map((run) =>
                  run.repository === gadgets
                    ? { ...run, repository: homelab }
                    : run,
                ),
                pass,
                readyQueue: { [scriptorium]: busy.readyQueue![widgets]! },
                lastClaim: { [scriptorium]: busy.lastClaim![widgets]! },
                ownerWaits,
              });
              for (const height of [24, 60]) {
                const text = await screen(setup, 80, height);
                assert.ok(text.split("\n").length <= height, text);
                assertFits(text, 80);
                if (height === 24)
                  assertCountedSections(text, [
                    [3, 3, 0],
                    [2, 2, 0],
                    [2, 3, 0],
                    [3, 6, 0],
                    [3 + first + second, 4, first + second],
                  ]);
                const rows = (title: string, before: string) =>
                  text.slice(text.indexOf(title), text.indexOf(before));

                const running = rows("RUNNING", "READY QUEUE");
                assert.match(
                  running,
                  /implement +#4 +claude-code\/claude-opus-5-5(?:@high)? .*42m/,
                );
                assert.match(
                  running,
                  /review +#7 +claude-code\/claude-opus-5-5(?:@high)? .*OVERDUE/,
                );
                assert.match(
                  running,
                  /implement +#9 +codex\/gpt-5\.5@xhigh .*1h35m/,
                );

                const queue = rows("READY QUEUE", "PROVIDERS");
                assert.match(
                  queue,
                  /lutzseverino\/scriptorium +■■ 2 ready now · oldest #12 waiting 3h12m/,
                );
                assert.match(queue, /lutzseverino\/homelab .*0 ready now/);

                const providers = rows("PROVIDERS", "RECENT ACTIVITY");
                assert.match(providers, /claude-code +●● 2\/2/);
                assert.match(providers, /codex +● 1\/1 .*93% used/);
                assert.match(providers, /owner hold.*13:20Z.*93%/);
                assert.match(providers, /usage hold.*93%.*until 17:00Z/);

                const activity = rows("RECENT ACTIVITY", "PROBLEMS").replace(
                  /\s+/g,
                  " ",
                );
                assert.match(activity, /lutzseverino\/scriptorium/);
                assert.match(activity, /#4 implement (?:13:48Z|42m ago)/);
                assert.match(activity, /#3 review (?:14:18Z|12m ago)/);
                assert.match(activity, /#3 review (?:14:19Z|11m ago)/);
                assert.match(activity, /lutzseverino\/homelab/);
                assert.equal(activity.match(/\bnone\b/g)?.length, 3);

                const problems = text.slice(text.indexOf("PROBLEMS"));
                assert.match(
                  problems,
                  new RegExp(`^PROBLEMS {2}${3 + first + second} `),
                );
                const descriptions = problems
                  .replace(/https:\/\/github\.com\/\S+/g, "")
                  .replace(/\s+/g, " ");
                assert.match(
                  descriptions,
                  new RegExp(`✕ ${failed} (?:pass )?failing`),
                );
                assert.match(descriptions, /#10 claim failed/);
                assert.ok(descriptions.includes(cause), problems);
                const waits = Object.values(ownerWaits).flatMap(
                  ({ issues }) => issues,
                );
                if (height === 60) {
                  for (const { url } of waits)
                    assert.ok(problems.includes(url), problems);
                } else if (waits.length) {
                  const wait = problems
                    .split("\n")
                    .find((line) => line.includes(waits[0]!.url));
                  assert.match(wait ?? "", /owner wait .* · Decide .*…$/);
                  for (const { url } of waits.slice(1))
                    assert.ok(!problems.includes(url), problems);
                }
              }
            },
          );
});

test("at 80 by 24 restricted rows go to runs, providers, queue, activity and problems in that order", async (t) => {
  for (const [count, expected] of [
    [
      21,
      [
        [21, 18, 3],
        [2, 0, 2],
        [2, 0, 3],
        [3, 0, 6],
        [4, 0, 5],
      ],
    ],
    [
      17,
      [
        [17, 17, 0],
        [2, 0, 2],
        [2, 1, 2],
        [3, 0, 6],
        [4, 0, 5],
      ],
    ],
    [
      14,
      [
        [14, 14, 0],
        [2, 1, 1],
        [2, 3, 0],
        [3, 0, 6],
        [4, 0, 5],
      ],
    ],
    [
      11,
      [
        [11, 11, 0],
        [2, 2, 0],
        [2, 3, 0],
        [3, 2, 4],
        [4, 0, 5],
      ],
    ],
    [
      5,
      [
        [5, 5, 0],
        [2, 2, 0],
        [2, 3, 0],
        [3, 6, 0],
        [4, 2, 3],
      ],
    ],
  ] satisfies [number, [number, number, number][]][]) {
    const setup = await world(t, {
      ...busy,
      runs: [
        ...busy.runs!,
        ...Array.from({ length: count - busy.runs!.length }, (_, index) => ({
          issue: 100 + index,
          startedAt: ago(1),
        })),
      ],
    });
    const text = await screen(setup, 80, 24);
    assertCountedSections(text, expected);
  }
});

test("a missing observation keeps refreshing at 80 by 24 with a long repository name", async (t) => {
  const setup = await world(t, {
    repositories: [
      "acme/repository-with-a-legitimate-long-name",
      widgets,
      gadgets,
    ],
  });
  rmSync(join(setup.state, "status.json"));
  const result = await run(setup, {
    isTTY: true,
    columns: 80,
    rows: 24,
    refreshes: 2,
    env: { NO_COLOR: "1" },
  });
  assert.equal(result.code, 0, result.errors.join("\n"));
  assert.deepEqual(result.sleeps, [300_000, 300_000]);
  for (const text of result.output.slice(0, 2)) {
    assertFits(text, 80);
    assert.match(text, /status unavailable: missing record/);
    const activity = sectionOf(text, "RECENT ACTIVITY").join("\n");
    assert.match(
      activity,
      /acme\/repository-with-a-legitimate-long-name\n +claimed +unavailable[^\n]*\n +published +unavailable[^\n]*\n +settled +unavailable/,
    );
  }
});

test("80-column run rows retain the complete provider and model with real repository names", async (t) => {
  const setup = await world(t, {
    ...busy,
    repositories: ["lutzseverino/scriptorium", "lutzseverino/homelab"],
    runs: busy.runs!.map(({ repository, ...run }) =>
      repository === gadgets
        ? { ...run, repository: "lutzseverino/homelab" }
        : run,
    ),
  });
  for (const height of [24, 60]) {
    const text = await screen(setup, 80, height);
    assertFits(text, 80);
    assert.match(
      text,
      /review +#7 +claude-code\/claude-opus-5-5(?:@high)? +.*OVERDUE/,
    );
    assert.match(
      text,
      /implement +#4 +claude-code\/claude-opus-5-5(?:@high)? +.*42m of 4h/,
    );
  }
});

test("a compact usage bar identifies both thresholds when they share a cell", async (t) => {
  const setup = await world(t, {
    ...busy,
    thresholds: { drainThreshold: 80, pauseThreshold: 82 },
  });
  const text = await screen(setup, 80, 24);
  assertFits(text, 80);
  const providers = text.slice(
    text.indexOf("PROVIDERS"),
    text.indexOf("RECENT ACTIVITY"),
  );
  assert.match(providers, /codex .*▕[^▏]*╫[^▏]*▏ 93% used/);
  assert.match(providers, /thresholds drain 80% · pause 82%/);
});

test("a terminal with eight owner waits shows the problem count and restores details with more height", async (t) => {
  const waits = Array.from({ length: 8 }, (_, index) => ({
    number: 20 + index,
    title: `Decide question ${index}`,
    url: `https://github.com/acme/widgets/issues/${20 + index}`,
  }));
  const setup = await world(t, {
    ...busy,
    ownerWaits: { [widgets]: { label: "state:owner", issues: waits } },
  });
  const text = await screen(setup, 80, 24);
  assert.ok(text.split("\n").length <= 24, text);
  assertFits(text, 80);
  assert.match(
    text,
    /▲ review +#7 .*OVERDUE\n.*● implement #4 .*\n.*#9 +codex/,
  );
  assert.match(text, /acme\/widgets +■■ 2 ready now · oldest #12/);
  assert.match(text, /codex +● 1\/1 full .* 93% used/);
  assert.match(sectionOf(text, "PROBLEMS")[0]!, /^PROBLEMS {2}11 /);
  assert.match(text, /\(\+8 more\)/);
  assert.ok(text.includes(waits[0]!.url), text);
  assert.doesNotMatch(text, /\/labels\/state%3Aowner/);
  assert.match(
    text,
    /acme\/widgets +claimed +#4 +implement +13:48Z[^\n]*\n +published +#3 +review +14:18Z[^\n]*\n +settled +#3 +review +14:19Z/,
  );
  assert.match(text, /✕ acme\/gadgets pass failing/);
  assert.match(text, /acme\/gadgets#10 launch failed/);
  assert.match(text, /owner hold 13:20Z/);
  // A terminal with room lists each wait with its title and link.
  const roomy = await screen(setup, 80, 60);
  for (const { number, title, url } of waits)
    assert.match(
      roomy,
      new RegExp(
        `acme/widgets#${number} waits on the owner\\n +${title}\\n +${url}\\n`,
      ),
    );
});

test("problems list a run as overdue whenever running work shows it so", async (t) => {
  // Clean at its 14:30 observation, due at 14:31, redrawn at 14:32.
  const setup = await world(t, { runs: [{ startedAt: ago(239) }] });
  const observed = await observe(setup.configuration, { now: () => now });
  const at = (minutes: number) =>
    renderFrame(observed, {
      now: new Date(now.getTime() + minutes * 60_000),
      width: 80,
      colour: false,
      pollSeconds: 300,
    });
  assert.match(at(0), /PROBLEMS {2}0 ─+\n {2}✓ none/);
  const later = at(2);
  assert.match(sectionOf(later, "RUNNING").join("\n"), /4h01m OVERDUE/);
  assert.match(
    sectionOf(later, "PROBLEMS").join("\n"),
    /^PROBLEMS {2}1 ─+\n {2}▲ acme\/widgets#4 implement overdue by 1m · limit 14:31Z/,
  );
});

test("wide characters in recorded text keep lines within the width", async (t) => {
  const setup = await world(t, {
    ...busy,
    pass: {
      [gadgets]: {
        failingSince: ago(35),
        failure: "\u23f0".repeat(45),
        lastPublication: null,
        lastSettlement: null,
      },
    },
  });
  for (const width of [80, 120]) {
    const text = await frame(setup, { width });
    assert.match(text, /\u23f0{20}/);
    assertFits(text, width);
  }
  assertFits(await screen(setup, 80, 24), 80);
});

test("a frame that fits its full layout builds no compact one", async (t) => {
  const setup = await world(t, busy);
  const observed = await observe(setup.configuration, { now: () => now });
  // Each layout the renderer builds reads the repositories' facts again.
  const reads = (height?: number) => {
    let count = 0;
    const view = new Proxy(observed.view, {
      get(target, property, receiver) {
        if (property === "repositories") count++;
        return Reflect.get(target, property, receiver);
      },
    });
    renderFrame(
      { ...observed, view },
      { now, width: 80, height, colour: false, pollSeconds: 300 },
    );
    return count;
  };
  assert.equal(reads(200), reads());
  assert.ok(reads() < reads(25), `${reads()} reads, ${reads(25)} compacted`);
});
