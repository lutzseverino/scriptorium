import assert from "node:assert/strict";
import {
  chmodSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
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
  const root = directory(t, () => chmodSync(state, 0o755));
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
      stateDirectory: state,
      implement: { total: 3, perRepository: 2 },
    }),
  );
  const configuration = readHostConfiguration(path, () => {});
  const updatedAt = ago(0.5);
  const runs: Run[] = (options.runs ?? []).map((run) => ({
    repository: widgets,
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
    [widgets, gadgets].map((name) => ({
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

function assertFits(text: string, width: number) {
  for (const line of text.replace(escapes, "").split("\n"))
    assert.ok(
      [...line].length <= width,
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
        /acme\/widgets +■■ 2 ready · oldest #12 waiting 3h12m$/,
      );
      assert.match(queue[2]!, /acme\/gadgets +0 ready/);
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
  }: {
    refreshes?: number;
    isTTY?: boolean;
    env?: WatchPorts["env"];
    between?: (sleep: number) => void;
    args?: string[];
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
    terminal: { isTTY, columns: () => 100, rows: () => 200 },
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
  // NO_COLOR keeps the redraw but drops every colour from the frame.
  const plain = await run(setup, { isTTY: true, env: { NO_COLOR: "1" } });
  for (const text of plain.output.slice(1, -1))
    assert.ok(
      ![`${esc}[H`, `${esc}[K`, `${esc}[J`]
        .reduce((rest, control) => rest.replaceAll(control, ""), text)
        .includes(esc),
    );
});

test("a frame taller than the terminal keeps its top and says what it cut", async (t) => {
  const setup = await world(t, busy);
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
    terminal: { isTTY: true, columns: () => 80, rows: () => 10 },
    env: {},
  });
  const lines = output[1]!.split("\n");
  assert.equal(lines.length, 10);
  assert.match(lines[0]!, /SCRIPTORIUM/);
  assert.match(lines[9]!, /^… \d+ more lines; enlarge the terminal/);
});

test("a resize redraws the last observation without reading it again", async (t) => {
  const setup = await world(t, busy);
  const interrupt = new AbortController();
  const output: string[] = [];
  let columns = 120;
  let resize = () => {};
  await watch([setup.path], {
    now: () => now,
    write: (text) => output.push(text),
    error: () => {},
    async sleep() {
      rmSync(join(setup.state, "status.json"));
      columns = 80;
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
  const [, wide, narrow] = output;
  assertFits(wide!, 120);
  assertFits(narrow!, 80);
  assert.ok(
    wide!
      .replace(escapes, "")
      .split("\n")
      .some((line) => [...line].length > 80),
  );
  assert.match(narrow!, /OVERDUE/);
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

test("the view renders and refreshes without writing, network, provider or usage calls", async (t) => {
  const setup = await world(t, busy);
  const files = () =>
    readdirSync(setup.state).map((file) => {
      const path = join(setup.state, file);
      return [file, readFileSync(path, "utf8"), statSync(path).mtimeMs];
    });
  const before = files();
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = () => {
    throw new Error("the view made a network call");
  };
  // A write to the state directory would fail.
  chmodSync(setup.state, 0o555);
  const { code, output, errors } = await run(setup, { refreshes: 3 });
  assert.equal(code, 0, errors.join("\n"));
  assert.equal(output.length, 3);
  assert.deepEqual(files(), before);
  assert.match(output[2]!, /93% used/);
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
