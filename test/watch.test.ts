import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, { readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters as strip } from "node:util";
import { providerStatus } from "../src/events.ts";
import type { Run } from "../src/factory.ts";
import { readHostConfiguration } from "../src/host-configuration.ts";
import { observe, status, type Observed } from "../src/status-command.ts";
import { hostStatus, writeStatus, type PassHealth } from "../src/status.ts";
import { watch, type WatchPorts } from "../src/watch.ts";
import { renderFrame } from "../src/watch-frame.ts";
import { directory } from "./fakes.ts";

// The live view over a synthetic state directory written through the
// host's own status writer.
const now = new Date("2026-12-06T14:30:00.000Z");
const ago = (minutes: number) =>
  new Date(now.getTime() - minutes * 60_000).toISOString();
const widgets = "lutzseverino/scriptorium";
const gadgets = "lutzseverino/homelab";
const clean: PassHealth = {
  failingSince: null,
  lastPublication: null,
  lastSettlement: null,
};

async function world(
  t: TestContext,
  { repository = widgets, legacy = false, waits = 0 } = {},
) {
  const repositories = [repository, gadgets];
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
      usage: { ...config.usage, drainThreshold: 80, pauseThreshold: 82 },
      stateDirectory: state,
      implement: { total: 3, perRepository: 2 },
    }),
  );
  const configuration = readHostConfiguration(path, () => {});
  const updatedAt = ago(0.5);
  const runs: Run[] = [4, 7, 9].map((issue) => ({
    repository: issue === 9 ? gadgets : repository,
    issue,
    provider: issue === 9 ? "codex" : "claude-code",
    model: issue === 9 ? "gpt-5.5" : "claude-opus-5-5",
    effort: "high",
    continuation: { attempt: 1, runKind: issue === 7 ? "review" : undefined },
    startedAt: ago(issue === 7 ? 250 : 42),
    log: "",
    exited: false,
    ended: null,
  }));
  const providers = ["claude-code", "codex"] as const;
  const reading = (provider: string) => ({
    used: provider === "codex" ? 93 : 64,
    at: ago(3),
    reset: ago(-150),
  });
  const control = (provider: string) => ({
    hold: provider === "codex" ? { since: ago(70), used: 93 } : null,
    reserve: null,
  });
  const ownMark = { issue: 3, runKind: "review" as const };
  const pass = {
    ...clean,
    lastPublication: { ...ownMark, at: ago(12) },
    lastSettlement: { ...ownMark, at: ago(11) },
  };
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
      pass: name === repository ? pass : clean,
      ownerWaits:
        name === repository && waits
          ? {
              label: "state:owner",
              issues: Array.from({ length: waits }, (_, i) =>
                wait(name, i + 1),
              ),
            }
          : null,
      readyQueue:
        name === repository ? [{ issue: 12, readySince: ago(192) }] : [],
      lastClaim:
        name === repository
          ? { at: ago(42), issue: 4, runKind: "implement" }
          : null,
    })),
    [],
    providers.map((provider) =>
      providerStatus(
        provider,
        updatedAt,
        reading(provider),
        null,
        control(provider),
        configuration.usage,
        runs.filter((run) => run.provider === provider).length,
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
      health: "healthy",
      observedAt: updatedAt,
      providers: {},
      runKinds: {} as never,
      problems: [],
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
  if (legacy) {
    delete status.runModels;
    for (const entry of status.repositories) {
      delete entry.readyQueue;
      delete entry.lastClaim;
    }
  }
  await writeStatus(join(state, "status.json"), status);
  const usage = providers.map((provider) => [
    provider,
    { reading: reading(provider), hold: null },
  ]);
  const owners = providers.map((provider) => [
    provider,
    { ...control(provider), draining: false },
  ]);
  writeFileSync(
    join(state, "usage.json"),
    JSON.stringify(Object.fromEntries(usage)),
  );
  writeFileSync(
    join(state, "owner.json"),
    JSON.stringify({ providers: Object.fromEntries(owners), applied: [] }),
  );
  // Observation times come from the files' modification times.
  for (const file of ["status.json", "usage.json", "owner.json"])
    utimesSync(join(state, file), new Date(updatedAt), new Date(updatedAt));
  return { path, state, configuration };
}

const wait = (repository: string, number: number) => ({
  number,
  title: "Choose the export format for the next scheduled publication",
  url: `https://github.com/${repository}/issues/${number}`,
});

const titles = [
  "RUNNING",
  "READY QUEUE",
  "PROVIDERS",
  "RECENT ACTIVITY",
  "PROBLEMS",
];
const dimensions = { now, width: 80, colour: false, pollSeconds: 300 };
const options = (height: number) => ({ ...dimensions, height });

function sections(text: string) {
  const lines = text.split("\n");
  const starts = titles.map((title) =>
    lines.findIndex((line) => line.startsWith(title)),
  );
  assert.ok(
    starts.every((index, i) => index > (starts[i - 1] ?? 0)),
    text,
  );
  return starts.map((index, i) =>
    lines
      .slice(index, starts[i + 1])
      .filter((line) => !line.startsWith("read-only")),
  );
}

function assertFits(text: string, width: number, height = Infinity) {
  const lines = strip(text).split("\n");
  assert.ok(lines.length <= height, text);
  for (const line of lines) {
    // The test fixtures use these two-cell characters alongside single-cell text.
    const extraCells =
      line.match(/[\p{Emoji_Presentation}、。〈〉]/gu)?.length ?? 0;
    const cells = [...line].length + extraCells;
    assert.ok(cells <= width, `${cells} cells for width ${width}: ${line}`);
  }
}

test("watch headings distinguish item totals from omitted detail rows", async (t) => {
  const setup = await world(t);
  const observed = await observe(setup.configuration, { now: () => now });
  // Keep the 15 rows ahead of Problems and give Problems four items with details.
  const health = observed.budget.health.repositories;
  health.push({ ...health[1]!, repository: "lutzseverino/postern" });
  for (const [index, entry] of health.entries())
    entry.pass = {
      ...entry.pass!,
      failingSince: ago(35),
      failure: [
        "The factory could not finish reading the repository's ready queue before the request failed.",
        "GitHub refused the repository read",
        "The repository's configuration could not be loaded",
      ][index]!,
    };
  if (observed.view.runs.state === "known")
    for (const run of observed.view.runs.value) run.limitAt = ago(-60);
  const codex = observed.budget.providers.find(
    ({ provider }) => provider === "codex",
  )!;
  codex.ownerHold = null;
  codex.reserve = { drainThreshold: 81, since: ago(10), until: null };
  observed.budget.credentials.health = "unhealthy";
  observed.budget.credentials.problems = [
    "The installation token could not be refreshed",
    "Implement admission is held",
    "Review admission is held",
    "Triage admission is held",
  ];

  const frame = renderFrame(observed, options(24));
  assertFits(frame, 80, 24);
  const problems = sections(frame)[4]!;
  assert.match(problems[0]!, /^PROBLEMS {2}4 \(\+8 more rows\) ─/);
  assert.equal(problems.length - 1, 3);
  assert.match(problems[2]!, /The factory could not finish.*…$/);
  assert.equal(
    strip(renderFrame(observed, { ...options(24), colour: true })),
    frame,
  );

  const oneHidden = sections(renderFrame(observed, options(31)))[4]!;
  assert.match(oneHidden[0]!, /^PROBLEMS {2}4 \(\+1 more row\) ─/);
  const allVisible = sections(renderFrame(observed, options(32)))[4]!;
  assert.match(allVisible[0]!, /^PROBLEMS {2}4 ─/);
  assert.equal(allVisible.length - 1, 11);

  const headingsOnly = sections(renderFrame(observed, options(6)));
  assert.deepEqual(
    headingsOnly.map(([heading]) => heading!.split(" ─")[0]),
    [
      "RUNNING  3 (+3 more rows)",
      "READY QUEUE  1 (+2 more rows)  implement cap host 2/3 · 2 per repository",
      "PROVIDERS  2 (+4 more rows)",
      "RECENT ACTIVITY  3 (+6 more rows)",
      "PROBLEMS  4 (+11 more rows)",
    ],
  );
  const unavailable = {
    state: "unavailable",
    problem: "status is older",
  } as const;
  observed.view.repositories[1]!.readyQueue = unavailable;
  assert.match(
    renderFrame(observed, options(6)),
    /^READY QUEUE {2}1\+ \(\+2 more rows\)/m,
  );
  observed.view.repositories[0]!.readyQueue = unavailable;
  assert.match(
    renderFrame(observed, options(6)),
    /^READY QUEUE {2}\? \(\+2 more rows\)/m,
  );
});

test("watch allocates 80-column frames in section priority order", async (t) => {
  const setup = await world(t);
  const original = await observe(setup.configuration, { now: () => now });
  const counts = [0, 1, 2, 3, 4];
  for (const failed of [widgets, gadgets])
    for (const first of counts)
      for (const second of counts)
        for (const cause of [
          "sandbox exited",
          "The factory's account could not be read",
          "same cause ".repeat(20),
        ])
          for (const height of [24, 60]) {
            const observed = structuredClone(original);
            const health = observed.budget.health.repositories;
            const waits = [first, second].map((count, i) =>
              Array.from({ length: count }, (_, n) =>
                wait(health[i]!.repository, 20 + i * 4 + n),
              ),
            );
            for (const [i, entry] of health.entries()) {
              entry.ownerWaits = { label: "state:owner", issues: waits[i]! };
              if (entry.repository === failed)
                Object.assign(entry.pass!, {
                  failingSince: ago(35),
                  failure: `${failed}#10 claim failed, so ${failed} waits for the next pass: ${cause}`,
                });
            }
            const frame = renderFrame(observed, options(height));
            assertFits(frame, 80, height);
            const parts = sections(frame);
            const expected = [3, 1, 2, 3, 3 + first + second];
            for (const [i, part] of parts.entries())
              assert.match(
                part[0]!,
                new RegExp(`^\\D+?  ${expected[i]}(?: |$)`),
              );
            for (const pattern of [
              /implement #4.*claude-code\/claude-opus-5-5/,
              /review #7.*OVERDUE/,
              /#9.*codex\/gpt-5\.5/,
              /1 ready now.*oldest #12 waiting 3h12m/,
              /0 ready now/,
              /codex.*1\/1.*93% used/,
              /owner hold/,
              /usage hold.*17:00Z/,
              /claimed #4 implement.*13:48Z/,
              /published #3 review.*14:18Z/,
              /settled #3 review.*14:19Z/,
              new RegExp(`${failed}.*failing`),
              /#10 claim failed.*(?:sandbox exited|factory's account|same cause)/,
            ])
              assert.match(frame, pattern);
            const problems = parts[4]!;
            const urls = waits.flat();
            if (height === 60)
              for (const { url } of urls) assert.ok(frame.includes(url), frame);
            else {
              assert.ok(
                problems[0]!.includes(
                  `(+${1 + urls.length} more ${urls.length ? "rows" : "row"})`,
                ),
                frame,
              );
              assert.equal(problems.length, 4, frame);
            }
            if (cause.length > 80)
              assert.match(
                problems.find((line) => line.includes("#10 claim failed"))!,
                /…$/,
              );
          }

  // At each boundary, the next row goes to the first section with details left.
  for (const [height, lengths] of [
    [8, [2, 0, 0, 0, 0]],
    [10, [3, 0, 1, 0, 0]],
    [14, [3, 1, 4, 0, 0]],
    [16, [3, 2, 4, 1, 0]],
    [22, [3, 2, 4, 6, 1]],
  ] as const) {
    const frame = renderFrame(original, options(height));
    assert.deepEqual(
      sections(frame).map((part) => part.length - 1),
      lengths,
    );
  }
});

test("watch uses the same bounded rows for recorded text and terminal modes", async (t) => {
  const setup = await world(t);
  const original = await observe(setup.configuration, { now: () => now });
  const unhealthy = structuredClone(original);
  unhealthy.budget.credentials.health = "unhealthy";
  unhealthy.budget.credentials.problems = [
    "\x1b\x07\u202e" + "⏰、。".repeat(40),
  ];
  const rows: [string, Observed, RegExp][] = [
    ["thresholds share a cell", original, /╫.*93% used.*drain 80%.*pause 82%/],
    [
      "model name fits beside the real repository",
      original,
      /lutzseverino\/scriptorium.*#7.*claude-code\/claude-opus-5-5/,
    ],
    ["overdue run at render time", original, /overdue by 10m/],
    ["wide and control characters", unhealthy, /␛␇�.*…/],
  ];
  for (const [name, changed, expected] of rows) {
    for (const width of [80, 120]) {
      const plain = renderFrame(changed, { ...options(60), width });
      assertFits(plain, width, 60);
      assert.match(plain, expected, name);
      assert.equal(
        strip(renderFrame(changed, { ...options(60), width, colour: true })),
        plain,
      );
      assert.equal(strip(plain), plain);
    }
  }
});

test("watch fits wide punctuation in pass failures", async (t) => {
  const setup = await world(t);
  const observed = await observe(setup.configuration, { now: () => now });
  Object.assign(observed.budget.health.repositories[0]!.pass!, {
    failingSince: ago(35),
    failure: "〈x〉".repeat(26),
  });

  for (const width of [80, 120]) {
    for (const colour of [false, true]) {
      await t.test(`${width} columns, ${colour ? "colour" : "plain"}`, () => {
        const frame = renderFrame(observed, { ...options(60), width, colour });
        assert.match(strip(frame), /^\s*〈x〉/m);
        assertFits(frame, width, 60);
      });
    }
  }
});

test("watch refreshes through missing, malformed and legacy status in each terminal mode", async (t) => {
  for (const [mode, env] of [
    ["piped", {}],
    ["colour", {}],
    ["plain", { NO_COLOR: "1" }],
    ["dumb", { TERM: "dumb" }],
  ] as const) {
    const setup = await world(t, {
      repository: `test/${"long-repository".repeat(7)}`,
      legacy: true,
    });
    const path = join(setup.state, "status.json");
    const saved = readFileSync(path);
    rmSync(path);
    const interrupt = new AbortController();
    const writes: string[] = [];
    let reads = 0;
    const code = await watch([setup.path], {
      now: () => now,
      write: (text) => writes.push(text),
      error: assert.fail,
      interrupt: interrupt.signal,
      env,
      terminal: { isTTY: mode !== "piped", columns: () => 80, rows: () => 24 },
      async sleep(ms, signal) {
        assert.equal(ms, setup.configuration.pollSeconds * 1000);
        assert.ok(!signal.aborted);
        switch (++reads) {
          case 1:
            writeFileSync(path, "{");
            break;
          case 2:
            writeFileSync(path, saved);
            break;
          default:
            interrupt.abort();
            assert.ok(signal.aborted);
        }
      },
    });
    assert.equal(code, 0);
    assert.equal(reads, 3);
    const frames = mode === "colour" ? writes.slice(1, -1) : writes.slice(0, 3);
    if (mode === "colour") {
      assert.equal(writes[0], "\x1b[?1049h\x1b[?25l");
      assert.equal(writes.at(-1), "\x1b[?25h\x1b[?1049l");
      assert.ok(frames.every((text) => text.startsWith("\x1b[H")));
    } else assert.equal(strip(writes.join("")), writes.join(""));
    for (const frame of frames) {
      const plain = strip(frame).trim();
      assertFits(
        plain,
        80,
        mode === "piped" || mode === "dumb" ? Infinity : 24,
      );
      assert.match(plain, /RECENT ACTIVITY {2}(?:\?|2\+)/);
    }
    assert.match(strip(frames[0]!), /status unavailable.*missing/i);
    assert.match(strip(frames[1]!), /status unavailable/);
    assert.match(strip(frames[2]!), /model unavailable/);
  }
});

test("the watch CLI restores the terminal after interrupts", async (t) => {
  const { path } = await world(t);
  const execFile = promisify(childProcess.execFile);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    for (const phase of ["refresh wait", "pending observation"] as const)
      await t.test(`${signal} during ${phase}`, async () => {
        const { stdout } = await execFile(
          "python3",
          ["test/fixtures/watch-pty.py", process.execPath, path, signal, phase],
          { cwd: join(import.meta.dirname, ".."), timeout: 12_000 },
        );
        const { code, output, diagnostic } = JSON.parse(stdout);
        assert.equal(code, 0, diagnostic);
        assert.ok(output.startsWith("\x1b[?1049h\x1b[?25l"));
        assert.ok(output.endsWith("\x1b[?25h\x1b[?1049l"));
      });
});

test("a failed resize restores the terminal and removes its listener", async (t) => {
  const { path } = await world(t);
  const interrupt = new AbortController();
  t.after(() => interrupt.abort());
  const terminal = new EventEmitter();
  const output: string[] = [];
  const waiting = Promise.withResolvers<AbortSignal>();
  const failure = new Error("could not format the resize time");
  const brokenClock = new Date(now);
  brokenClock.toISOString = () => {
    throw failure;
  };
  let failNextResize = false;
  const view = watch([path], {
    now() {
      if (!failNextResize) return now;
      failNextResize = false;
      return brokenClock;
    },
    write: (text) => output.push(text),
    error: assert.fail,
    interrupt: interrupt.signal,
    async sleep(_ms, signal) {
      waiting.resolve(signal);
      await sleep(2000, undefined, { signal }).catch(() => {});
    },
    terminal: {
      isTTY: true,
      columns: () => 80,
      onResize(listener) {
        terminal.on("resize", listener);
        return () => terminal.off("resize", listener);
      },
    },
    env: {},
  });
  const refreshWait = await waiting.promise;
  failNextResize = true;
  // Dispatch both events outside watch's call stack, as the real terminal does.
  assert.doesNotThrow(() => terminal.emit("resize"));
  terminal.emit("resize");
  assert.ok(refreshWait.aborted);
  await assert.rejects(view, (error) => {
    assert.equal(error, failure);
    assert.equal(terminal.listenerCount("resize"), 0);
    assert.equal(output.length, 3);
    assert.equal(output[2], "\x1b[?25h\x1b[?1049l");
    return true;
  });
});

test("watch compatibility at its public entry points", async (t) => {
  const setup = await world(t);
  for (const row of [
    "usage",
    "read-only",
    "status bytes",
    "resize",
    "SIGINT",
  ] as const)
    await t.test(row, async (t) => {
      const interrupt = new AbortController();
      const output: string[] = [];
      const ports: WatchPorts = {
        now: () => now,
        write: (text) => output.push(text),
        error: assert.fail,
        sleep: async () => interrupt.abort(),
        interrupt: interrupt.signal,
        terminal: { isTTY: false, columns: () => 80 },
        env: {},
      };
      switch (row) {
        case "usage": {
          const errors: string[] = [];
          for (const args of [[], ["--json"], [setup.path, "--json"]])
            assert.equal(
              await watch(args, {
                ...ports,
                error: (error) => errors.push(error),
              }),
              2,
            );
          assert.equal(errors.length, 3);
          assert.ok(errors.every((line) => line.startsWith("Usage:")));
          break;
        }
        case "read-only": {
          const attempts: string[] = [];
          for (const [target, methods] of [
            [
              fs,
              [
                "writeFileSync",
                "writeFile",
                "appendFileSync",
                "renameSync",
                "mkdirSync",
                "rmSync",
              ],
            ],
            [childProcess, ["spawn", "spawnSync", "execFile", "execFileSync"]],
            [globalThis, ["fetch"]],
          ] as const)
            for (const method of methods)
              t.mock.method(
                target as unknown as Record<string, () => unknown>,
                method,
                () => {
                  attempts.push(method);
                  assert.fail(method);
                },
              );
          syncBuiltinESMExports();
          try {
            assert.equal(await watch([setup.path], ports), 0);
          } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
          }
          assert.deepEqual(attempts, []);
          assert.match(output.join(""), /93% used/);
          break;
        }
        case "status bytes": {
          const legacy = await world(t, { legacy: true });
          const additive = await world(t);
          for (const args of [[], ["--json"]]) {
            const values: string[] = [];
            for (const world of [additive, legacy]) {
              const lines: string[] = [];
              assert.equal(
                await status([world.path, ...args], {
                  now: () => now,
                  print: (line) => lines.push(line),
                  error: assert.fail,
                }),
                0,
              );
              values.push(lines.join("\n").replaceAll(world.state, "<state>"));
            }
            assert.equal(values[0], values[1]);
          }
          break;
        }
        case "resize": {
          const local = await world(t);
          let resize: () => void = () =>
            assert.fail("resize was never installed");
          let at = now;
          let width = 120;
          await watch([local.path], {
            ...ports,
            now: () => at,
            terminal: {
              isTTY: true,
              columns: () => width,
              onResize(listener) {
                resize = listener;
                return () => {};
              },
            },
            async sleep() {
              rmSync(join(local.state, "status.json"));
              at = new Date(now.getTime() + 60_000);
              width = 80;
              resize();
              interrupt.abort();
            },
          });
          assert.match(strip(output[1]!), /30s old/);
          assert.match(strip(output[2]!), /1m old/);
          assert.match(strip(output[2]!), /4h11m OVERDUE/);
          assertFits(output[2]!, 80);
          break;
        }
        case "SIGINT": {
          const setup = await world(t, { waits: 6000 });
          const child = childProcess.spawn(
            process.execPath,
            ["src/main.ts", "watch", setup.path],
            {
              cwd: join(import.meta.dirname, ".."),
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
          t.after(() => {
            clearTimeout(timer);
            child.kill("SIGKILL");
          });
          const exited = once(child, "exit");
          const closed = once(child, "close");
          assert.ok(
            await Promise.race([
              once(child.stdout, "readable").then(() => true),
              exited.then(() => false),
            ]),
          );
          assert.ok(child.kill("SIGINT"));
          await Promise.race([exited, sleep(100)]);
          let output = "";
          for await (const chunk of child.stdout.setEncoding("utf8"))
            output += chunk;
          assert.deepEqual(await closed, [0, null]);
          assert.equal(output.match(/owner wait https:/g)?.length, 6000);
          assert.match(output, /read-only .* Ctrl-C quits\n\n$/);
          break;
        }
      }
    });
});
