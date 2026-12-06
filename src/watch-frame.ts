// The live view's render step: one frame of text from an observation, the
// current time, the terminal width and whether colour is available. It reads
// nothing and writes nothing, so tests need no terminal.
import type {
  Fact,
  LaunchBudget,
  Observation,
  Observed,
  ViewRun,
} from "./status-command.ts";

// The colour set: four hues for state and two weights for hierarchy. Every
// fact a colour marks also has a word or glyph, so plain text loses none.
const styles = {
  bold: "1",
  dim: "2",
  red: "31",
  green: "32",
  yellow: "33",
  cyan: "36",
} as const;
type Style = keyof typeof styles;

type Span = { text: string; styles: Style[] };
type Line = Span[];

const span = (text: string, ...applied: Style[]): Span => ({
  text,
  styles: applied,
});

// Terminal cells a code point takes: wide East Asian and emoji ranges take
// two, combining marks none.
function cells(text: string): number {
  let total = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (
      (code >= 0x300 && code <= 0x36f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0xfe00 && code <= 0xfe0f)
    )
      continue;
    total +=
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd)
        ? 2
        : 1;
  }
  return total;
}

const lineCells = (line: Line) =>
  line.reduce((sum, { text }) => sum + cells(text), 0);

// The line cut to `width` cells, ending in an ellipsis when cut.
function fit(line: Line, width: number): Line {
  if (lineCells(line) <= width) return line;
  const kept: Line = [];
  let room = width - 1;
  for (const { text, styles } of line) {
    let taken = "";
    for (const character of text) {
      const size = cells(character);
      if (size > room) break;
      taken += character;
      room -= size;
    }
    kept.push({ text: taken, styles });
    if (taken !== text) {
      kept.push({ text: "…", styles });
      break;
    }
  }
  return kept;
}

function emit(line: Line, colour: boolean): string {
  const text = line
    .map(({ text, styles: applied }) =>
      colour && applied.length && text
        ? `\x1b[${applied.map((style) => styles[style]).join(";")}m${text}\x1b[0m`
        : text,
    )
    .join("");
  return colour ? text : text.trimEnd();
}

const pad = (text: string, width: number) =>
  text + " ".repeat(Math.max(0, width - cells(text)));

// The text cut to `width` cells with an ellipsis, then padded to it.
function column(text: string, width: number): string {
  return pad(
    fit([span(text)], width)
      .map(({ text }) => text)
      .join(""),
    width,
  );
}

// "12:04Z" on the frame's day, "Dec 4 12:04Z" otherwise.
function clock(at: string, now: Date): string {
  const date = new Date(at);
  const time = `${date.toISOString().slice(11, 16)}Z`;
  return date.toISOString().slice(0, 10) === now.toISOString().slice(0, 10)
    ? time
    : `${date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} ${time}`;
}

// A duration in its two largest units: 18s, 42m, 3h12m, 2d4h.
function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return `${hours}h${minutes % 60 ? `${String(minutes % 60).padStart(2, "0")}m` : ""}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

const since = (at: string, now: Date) =>
  duration(now.getTime() - Date.parse(at));

// A bar of `size` cells filled to `fraction`, with the cells at `marks`
// replaced by a threshold marker in its own style.
function bar(
  fraction: number,
  size: number,
  fill: Style,
  marks: { at: number; style: Style }[] = [],
): Span[] {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * size);
  const spans: Span[] = [span("▕", "dim")];
  for (let cell = 0; cell < size; cell++) {
    const mark = marks.find(
      ({ at }) => Math.min(size - 1, Math.floor(at * size)) === cell,
    );
    spans.push(
      mark
        ? span("┃", mark.style, "bold")
        : cell < filled
          ? span("█", fill)
          : span("░", "dim"),
    );
  }
  spans.push(span("▏", "dim"));
  return spans;
}

export type FrameOptions = {
  now: Date;
  width: number;
  colour: boolean;
  pollSeconds: number;
};

type RepositoryRows = { repository: string; rows: Line[] }[];

function section(title: string, count: string, width: number): Line {
  const head = `${title}${count ? `  ${count}` : ""} `;
  return [
    span(title, "bold"),
    ...(count ? [span(`  ${count}`, "bold", "cyan")] : []),
    span(` ${"─".repeat(Math.max(0, width - cells(head)))}`, "dim"),
  ];
}

const unavailableLine = (problem: string): Line => [
  span("  ? ", "yellow"),
  span("unavailable", "yellow"),
  span(`: ${problem}`, "dim"),
];

// Rows grouped by repository, in the order given: beside the repository's
// name, or under it when stacked or when the name would crowd them.
const stackedIndent = 4;
function byRepository(
  entries: RepositoryRows,
  width: number,
  nameWidth: number,
  stacked = false,
): Line[] {
  const inline = !stacked && nameWidth + 4 <= width * 0.4;
  return entries.flatMap(({ repository, rows }) =>
    inline
      ? rows.map((row, index) => [
          span(
            `  ${column(index === 0 ? repository : "", nameWidth)}  `,
            ...(index === 0 ? (["bold"] as Style[]) : []),
          ),
          ...row,
        ])
      : [
          [span(`  ${repository}`, "bold")],
          ...rows.map((row) => [span(" ".repeat(stackedIndent)), ...row]),
        ],
  );
}

function running(
  runs: Fact<ViewRun[]>,
  repositories: string[],
  options: FrameOptions,
): Line[] {
  if (runs.state === "unavailable")
    return [
      section("RUNNING", "", options.width),
      unavailableLine(runs.problem),
    ];
  const { now, width } = options;
  const names = [
    ...repositories,
    ...new Set(
      runs.value
        .map(({ repository }) => repository)
        .filter((repository) => !repositories.includes(repository)),
    ),
  ];
  const timingWidth = Math.max(
    11,
    ...runs.value.map((run) => lineCells(runState(run, now).timing)),
  );
  const lines = names.map((repository) => {
    const own = runs.value
      .filter((run) => run.repository === repository)
      .sort(
        (a, b) =>
          Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
          a.issue - b.issue,
      );
    return {
      repository,
      rows: own.length
        ? own.map((run) => runRow(run, now, width - stackedIndent, timingWidth))
        : [[span("idle", "dim")]],
    };
  });
  const active = runs.value.filter(({ phase }) => phase !== "exited").length;
  return [
    section("RUNNING", String(active), width),
    ...byRepository(lines, width, nameWidth(names), true),
  ];
}

// A run's state as its row shows it: a glyph, how far it is through its time
// limit, and its timing words, which name any state its colour marks.
function runState(run: ViewRun, now: Date) {
  const started = Date.parse(run.startedAt);
  const limit = Date.parse(run.limitAt) - started;
  const elapsed = duration(now.getTime() - started);
  const fraction = limit > 0 ? (now.getTime() - started) / limit : 1;
  const overdue = Date.parse(run.limitAt) <= now.getTime();
  const [glyph, style, word]: [string, Style, string | null] = overdue
    ? ["▲", "red", "OVERDUE"]
    : run.phase === "stopping"
      ? ["◐", "yellow", "stopping"]
      : run.phase === "exited"
        ? ["○", "dim", run.resultPosted ? "settling" : "publishing"]
        : ["●", "green", null];
  const timing: Span[] = word
    ? [span(`${elapsed} `, "dim"), span(word, style, "bold")]
    : [span(`${elapsed} of ${duration(limit)}`, "dim")];
  return {
    glyph,
    style,
    timing,
    fraction,
    fill: (overdue ? "red" : fraction >= 0.8 ? "yellow" : "green") as Style,
  };
}

// One run's row. Every row of a frame shares its column widths, so the time
// bars line up and the model takes the room the other columns leave.
function runRow(
  run: ViewRun,
  now: Date,
  width: number,
  timingWidth: number,
): Line {
  const { glyph, style, timing, fraction, fill } = runState(run, now);
  const model =
    run.model.state === "known"
      ? `${run.model.value.provider}/${run.model.value.model}@${run.model.value.effort}`
      : "model unavailable";
  const room = Math.max(
    6,
    Math.min(44, width - (2 + 10 + 6 + 1 + 10 + 1 + timingWidth)),
  );
  return [
    span(`${glyph} `, style, "bold"),
    span(pad(run.runKind, 10)),
    span(pad(`#${run.issue}`, 6), "bold"),
    span(
      column(model, room),
      ...((run.model.state === "known" ? [] : ["yellow"]) as Style[]),
    ),
    span(" "),
    ...bar(fraction, 8, fill),
    span(" "),
    ...timing,
  ];
}

const nameWidth = (names: string[]) =>
  Math.min(32, Math.max(8, ...names.map(cells)));

function queue(observed: Observed, options: FrameOptions): Line[] {
  const { budget, view } = observed;
  const { now, width } = options;
  const known = view.repositories.flatMap(({ readyQueue }) =>
    readyQueue.state === "known" ? [readyQueue.value.length] : [],
  );
  const total = known.length
    ? `${known.reduce((sum, value) => sum + value, 0)}${known.length < view.repositories.length ? "+" : ""}`
    : "";
  const lines = view.repositories.map(({ repository, readyQueue }) => {
    const paused = budget.coverage.repositories.find(
      (entry) => entry.repository === repository,
    )?.paused;
    const implement = budget.capacity.repositories.find(
      (entry) => entry.repository === repository,
    )?.implement;
    const pause: Span[] = [
      ...(implement?.limit != null &&
      implement.running !== null &&
      implement.running >= implement.limit
        ? [
            span(
              ` · implement cap ${implement.running}/${implement.limit}`,
              "yellow",
            ),
          ]
        : []),
      ...(paused
        ? [
            span(` · paused (${paused.cause}): `, "yellow"),
            span(paused.reason, "dim"),
          ]
        : []),
    ];
    if (readyQueue.state === "unavailable")
      return {
        repository,
        rows: [[...unavailableLine(readyQueue.problem).slice(1), ...pause]],
      };
    const items = readyQueue.value;
    if (!items.length)
      return { repository, rows: [[span("0 ready", "dim"), ...pause]] };
    const oldest = items[0]!;
    return {
      repository,
      rows: [
        [
          span("■".repeat(Math.min(items.length, 12)), "cyan"),
          span(items.length > 12 ? "+ " : " ", "cyan"),
          span(`${items.length} ready`, "bold"),
          span(" · oldest ", "dim"),
          span(`#${oldest.issue}`, "bold"),
          span(` waiting ${since(oldest.readySince, now)}`, "yellow"),
          ...pause,
        ],
      ],
    };
  });
  const { host, repositories } = budget.capacity;
  const limits = [
    host.implement.limit !== null &&
      `host ${host.implement.running ?? "?"}/${host.implement.limit} in use`,
    repositories[0]?.implement.limit != null &&
      `${repositories[0].implement.limit} per repository`,
  ].filter((part): part is string => typeof part === "string");
  return [
    section("READY QUEUE", total, width),
    ...byRepository(
      lines,
      width,
      nameWidth(view.repositories.map(({ repository }) => repository)),
    ),
    ...(limits.length
      ? [
          [
            span("  implement cap  ", "dim"),
            span(
              limits.join(" · "),
              ...((host.implement.free === 0 ? ["yellow"] : []) as Style[]),
            ),
            ...(host.implement.free === 0
              ? [span(" · ready issues wait for a slot", "yellow")]
              : []),
          ],
        ]
      : []),
  ];
}

type BudgetProvider = LaunchBudget["providers"][number];

function providers(budget: LaunchBudget, options: FrameOptions): Line[] {
  const { width } = options;
  const names = budget.providers.map(({ provider }) => provider);
  // Every provider's usage bar starts in the same column.
  const slotWidth = Math.max(
    ...budget.providers.map(({ cap, running }) =>
      cells(slotText(cap, running)),
    ),
  );
  return [
    section("PROVIDERS", "", width),
    ...budget.providers.flatMap((provider) =>
      providerLines(provider, nameWidth(names), slotWidth, options),
    ),
  ];
}

// A provider's slots: a pip per slot up to eight, then running against cap.
const pipLimit = 8;
const slotText = (cap: number, running: number | null) =>
  `${cap <= pipLimit && running !== null ? `${"●".repeat(cap)} ` : ""}${running ?? "?"}/${cap} running`;

function providerLines(
  provider: BudgetProvider,
  nameWidth: number,
  slotWidth: number,
  { now }: FrameOptions,
): Line[] {
  const { cap, running } = provider;
  const full = running !== null && running >= cap;
  const pips =
    cap <= pipLimit && running !== null
      ? [
          span("●".repeat(Math.min(running, cap)), full ? "yellow" : "green"),
          span("○".repeat(Math.max(0, cap - running)), "dim"),
          span(" "),
        ]
      : [];
  const slots = [
    ...pips,
    span(
      `${running ?? "?"}/${cap}`,
      "bold",
      ...((running === null ? ["yellow"] : []) as Style[]),
    ),
    span(pad(" running", 9 + slotWidth - cells(slotText(cap, running))), "dim"),
  ];
  const { drainThreshold, pauseThreshold, effectiveDrainThreshold } =
    provider.thresholds;
  const drain = effectiveDrainThreshold ?? drainThreshold;
  const thresholds = [
    drain !== null && `drain ${drain}%`,
    pauseThreshold !== null && `pause ${pauseThreshold}%`,
  ].filter((part): part is string => typeof part === "string");
  const usage: Span[] =
    provider.usage.state === "known"
      ? (() => {
          const { used, reset } = provider.usage.reading;
          const fill: Style =
            pauseThreshold !== null && used >= pauseThreshold
              ? "red"
              : drain !== null && used >= drain
                ? "yellow"
                : "green";
          return [
            ...bar(used / 100, 20, fill, [
              ...(drain !== null
                ? [{ at: drain / 100, style: "yellow" as Style }]
                : []),
              ...(pauseThreshold !== null
                ? [{ at: pauseThreshold / 100, style: "red" as Style }]
                : []),
            ]),
            span(` ${Math.round(used)}% used`, "bold", fill),
            ...(reset ? [span(` · resets ${clock(reset, now)}`, "dim")] : []),
          ];
        })()
      : [span("usage unknown", "yellow")];
  const lines: Line[] = [
    [
      span(`  ${column(provider.provider, nameWidth)}  `, "bold"),
      ...slots,
      span(" "),
      ...usage,
    ],
  ];
  const detail = (glyph: string, style: Style, text: string, note = "") =>
    lines.push([
      span(" ".repeat(nameWidth + 4)),
      span(`${glyph} `, style, "bold"),
      span(text, style),
      ...(note ? [span(` · ${note}`, "dim")] : []),
    ]);
  if (thresholds.length)
    lines.push([
      span(" ".repeat(nameWidth + 4)),
      span(`thresholds ${thresholds.join(" · ")}`, "dim"),
    ]);
  if (provider.ownerHold)
    detail(
      "✕",
      "red",
      `owner hold since ${clock(provider.ownerHold.since, now)}${provider.ownerHold.used === null ? "" : ` at ${provider.ownerHold.used}%`}`,
      "needs an owner resume",
    );
  if (provider.usageHold)
    detail(
      "■",
      "yellow",
      `usage hold at ${Math.round(provider.usageHold.used)}% since ${clock(provider.usageHold.since, now)}`,
      `holds new claims until ${clock(provider.usageHold.until, now)}`,
    );
  else if (
    provider.reason === "pause-threshold" ||
    provider.reason === "drain-threshold"
  )
    detail(
      "■",
      provider.reason === "pause-threshold" ? "red" : "yellow",
      `claims held: usage at its ${provider.reason === "pause-threshold" ? "pause" : "drain"} threshold`,
      "waits for usage to fall",
    );
  if (provider.reserve)
    detail(
      "↑",
      "cyan",
      `reserve raises drain to ${provider.reserve.drainThreshold}%`,
      provider.reserve.until
        ? `until ${clock(provider.reserve.until, now)}`
        : "until the provider reports a reset",
    );
  if (full)
    detail(
      "■",
      "yellow",
      `at its cap of ${cap}`,
      "new claims wait for a free slot",
    );
  if (provider.claimsHeld === null)
    detail("?", "yellow", "whether claims are held is unavailable");
  return lines;
}

function activity(observed: Observed, options: FrameOptions): Line[] {
  const { budget, view } = observed;
  const { now, width } = options;
  const mark = (
    verb: string,
    fact: Fact<{ at: string; issue: number; runKind: string } | null>,
  ): Line =>
    fact.state === "unavailable"
      ? [span(pad(verb, 10), "dim"), ...unavailableLine(fact.problem).slice(1)]
      : fact.value === null
        ? [span(pad(verb, 10), "dim"), span("none", "dim")]
        : [
            span(pad(verb, 10)),
            span(pad(`#${fact.value.issue}`, 6), "bold"),
            span(` ${pad(fact.value.runKind, 9)} `),
            span(clock(fact.value.at, now)),
            span(` · ${since(fact.value.at, now)} ago`, "dim"),
          ];
  const lines = view.repositories.map(({ repository, lastClaim }) => {
    const pass = budget.health.repositories.find(
      (entry) => entry.repository === repository,
    )?.pass;
    const health: Fact<typeof pass> = pass
      ? { state: "known", value: pass }
      : {
          state: "unavailable",
          problem:
            budget.health.observation.problem ??
            "unavailable health observation",
        };
    return {
      repository,
      rows: [
        mark("claimed", lastClaim),
        mark(
          "published",
          health.state === "known"
            ? { state: "known", value: health.value!.lastPublication }
            : health,
        ),
        mark(
          "settled",
          health.state === "known"
            ? { state: "known", value: health.value!.lastSettlement }
            : health,
        ),
      ],
    };
  });
  return [
    section("RECENT ACTIVITY", "", width),
    ...byRepository(
      lines,
      width,
      nameWidth(view.repositories.map(({ repository }) => repository)),
    ),
  ];
}

function problems(observed: Observed, options: FrameOptions): Line[] {
  const { budget, view } = observed;
  const { now, width } = options;
  const lines: Line[] = [];
  let count = 0;
  const problem = (glyph: string, style: Style, ...rest: Span[]) => {
    count++;
    lines.push([span(`  ${glyph} `, style, "bold"), ...rest]);
  };
  // Detail under a problem, wrapped to the width, at most three lines.
  const detail = (text: string, ...applied: Style[]) => {
    const room = width - 6;
    const wrapped: string[] = [];
    let current = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
      if (current && cells(current) + 1 + cells(word) > room) {
        wrapped.push(current);
        current = word;
      } else current = current ? `${current} ${word}` : word;
    }
    if (current) wrapped.push(current);
    const shown = wrapped.slice(0, 3);
    if (wrapped.length > 3)
      shown[2] = `${shown[2]} ${wrapped.slice(3).join(" ")}`;
    for (const line of shown)
      lines.push([span("      "), span(line, ...applied)]);
  };
  for (const { repository, pass } of budget.health.repositories)
    if (pass?.failingSince) {
      problem(
        "✕",
        "red",
        span(repository, "bold"),
        span(
          ` pass failing since ${clock(pass.failingSince, now)} (${since(pass.failingSince, now)})`,
          "red",
        ),
      );
      if (pass.failure) detail(pass.failure, "dim");
    }
  for (const run of budget.health.overdueRuns ?? [])
    problem(
      "▲",
      "red",
      span(`${run.repository}#${run.issue}`, "bold"),
      span(` ${run.runKind} overdue by ${since(run.limitAt, now)}`, "red"),
      span(` · limit ${clock(run.limitAt, now)} · ${run.phase}`, "dim"),
    );
  for (const { repository, ownerWaits } of budget.health.repositories)
    for (const issue of ownerWaits?.issues ?? []) {
      problem(
        "?",
        "yellow",
        span(`${repository}#${issue.number}`, "bold"),
        span(" waits on the owner", "yellow"),
      );
      detail(issue.title);
      lines.push([span("      "), span(issue.url, "cyan")]);
    }
  for (const provider of budget.providers)
    if (provider.ownerHold)
      problem(
        "?",
        "yellow",
        span(provider.provider, "bold"),
        span(" waits on the owner's resume", "yellow"),
        span(
          ` · owner hold since ${clock(provider.ownerHold.since, now)}`,
          "dim",
        ),
      );
  const { credentials } = budget;
  if (credentials.health !== "healthy") {
    const unhealthy = credentials.health === "unhealthy";
    problem(
      unhealthy ? "✕" : "?",
      unhealthy ? "red" : "yellow",
      span(`credentials ${credentials.health}`, unhealthy ? "red" : "yellow"),
    );
    for (const text of credentials.problems) detail(text, "dim");
  }
  // Unavailable observations, one problem per cause, naming each fact it
  // hides and where.
  const causes = new Map<string, Map<string, string[]>>();
  const unavailable = (
    subject: string,
    where: string | null,
    seen: Pick<Observation, "state" | "problem" | "source">,
  ) => {
    if (seen.state !== "unavailable") return;
    const cause = `${seen.source}: ${seen.problem ?? "unavailable"}`;
    const subjects = causes.get(cause) ?? new Map<string, string[]>();
    subjects.set(subject, [
      ...(subjects.get(subject) ?? []),
      ...(where ? [where] : []),
    ]);
    causes.set(cause, subjects);
  };
  unavailable("capacity", null, budget.capacity.observation);
  unavailable("coverage", null, budget.coverage.observation);
  unavailable("health", null, budget.health.observation);
  unavailable("model admissions", null, budget.modelAdvice.observation);
  for (const provider of budget.providers)
    for (const [kind, seen] of Object.entries(provider.observations))
      unavailable(`provider ${kind}`, provider.provider, seen);
  const fact = (subject: string, where: string | null, value: Fact<unknown>) =>
    value.state === "unavailable" &&
    unavailable(subject, where, {
      state: "unavailable",
      source: "status.json",
      problem: value.problem,
    });
  fact("running work", null, view.runs);
  if (view.runs.state === "known")
    for (const run of view.runs.value)
      fact("run model", `${run.repository}#${run.issue}`, run.model);
  for (const { repository, readyQueue, lastClaim } of view.repositories) {
    fact("ready queue", repository, readyQueue);
    fact("latest claim", repository, lastClaim);
  }
  for (const [cause, subjects] of causes) {
    problem("!", "yellow", span("unavailable: ", "yellow"), span(cause));
    detail(
      [...subjects]
        .map(([subject, places]) =>
          places.length ? `${subject} (${places.join(", ")})` : subject,
        )
        .join(" · "),
      "dim",
    );
  }
  return [
    section("PROBLEMS", String(count), width),
    ...(lines.length
      ? lines
      : [[span("  ✓ ", "green", "bold"), span("none", "green")]]),
  ];
}

// The observation's frame: a header with its time and age, then running
// work, the ready queue, provider capacity, recent activity and problems.
// Seam (deferred): human rendering of the status observation; consumers: 1 (watch); extract at 3.
export function renderFrame(observed: Observed, options: FrameOptions): string {
  const width = Math.max(20, Math.floor(options.width));
  const fitted = { ...options, width };
  const { budget, view } = observed;
  const { now } = options;
  const pass = budget.coverage.observation;
  const title: Line = [
    span("SCRIPTORIUM", "bold", "cyan"),
    span(" live factory", "bold"),
  ];
  const age: Line =
    pass.state === "unavailable"
      ? [
          span("status unavailable", "red", "bold"),
          span(`: ${pass.problem ?? ""}`, "dim"),
        ]
      : [
          span("observed ", "dim"),
          span(clock(pass.at!, now)),
          span(" · ", "dim"),
          span(
            `${since(pass.at!, now)} old`,
            ...((now.getTime() - Date.parse(pass.at!) >
            options.pollSeconds * 2000
              ? ["yellow"]
              : []) as Style[]),
          ),
          span(` · every ${duration(options.pollSeconds * 1000)}`, "dim"),
        ];
  const gap = width - lineCells(title) - lineCells(age);
  const header: Line[] =
    gap >= 2 ? [[...title, span(" ".repeat(gap)), ...age]] : [title, age];
  const lines: Line[] = [
    ...header,
    [],
    ...running(
      view.runs,
      view.repositories.map(({ repository }) => repository),
      fitted,
    ),
    [],
    ...queue(observed, fitted),
    [],
    ...providers(budget, fitted),
    [],
    ...activity(observed, fitted),
    [],
    ...problems(observed, fitted),
    [],
    [
      span("read-only · ", "dim"),
      span(`rendered ${now.toISOString().slice(11, 19)}Z`, "dim"),
      span(" · Ctrl-C quits", "dim"),
    ],
  ];
  return lines.map((line) => emit(fit(line, width), options.colour)).join("\n");
}
