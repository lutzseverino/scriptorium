// The live view's render step: one frame of text from an observation, the
// current time, the terminal width and whether colour is available. It reads
// nothing and writes nothing, so tests need no terminal.
import {
  isOverdue,
  overdueRuns,
  type Fact,
  type LaunchBudget,
  type Observation,
  type Observed,
  type ViewRun,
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

// Recorded text, such as issue titles and pass failures, as printable
// content: a control character shows as its Unicode control picture, and a C1
// or bidirectional control as the replacement character, so no recorded value
// can move the cursor, change colours or reorder the frame.
export function printable(text: string): string {
  let shown = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    shown +=
      code < 0x20
        ? String.fromCodePoint(0x2400 + code)
        : code === 0x7f
          ? "\u2421"
          : (code >= 0x80 && code <= 0x9f) ||
              code === 0x200e ||
              code === 0x200f ||
              (code >= 0x202a && code <= 0x202e) ||
              (code >= 0x2066 && code <= 0x2069)
            ? "\ufffd"
            : character;
  }
  return shown;
}

// Every span's text is printable before it is measured or styled.
const span = (text: string, ...applied: Style[]): Span => ({
  text: printable(text),
  styles: applied,
});

// Terminal cells text takes: wide East Asian characters and characters
// with emoji presentation take two, as does a pictograph a variation
// selector asks to show as emoji; combining marks, joiners and selectors
// take none.
const wide =
  /[\p{Emoji_Presentation}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;
// Characters that take no cell: combining marks, the variation selectors
// among them, zero-width spaces and joiners, and directional marks.
const combining = /[\p{Mn}\p{Me}]/u;
const zeroWidth = (character: string) => {
  const code = character.codePointAt(0)!;
  return (
    combining.test(character) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2060
  );
};
const pictograph = /\p{Extended_Pictographic}/u;
function cells(text: string): number {
  let total = 0;
  let previous = "";
  for (const character of text) {
    total +=
      character === "\ufe0f" &&
      pictograph.test(previous) &&
      !wide.test(previous)
        ? 1
        : zeroWidth(character)
          ? 0
          : wide.test(character)
            ? 2
            : 1;
    previous = character;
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
    let previous = "";
    for (const character of text) {
      const size = cells(previous + character) - cells(previous);
      if (size > room) break;
      taken += character;
      room -= size;
      previous = character;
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

const markCell = (fraction: number, size: number) =>
  Math.min(size - 1, Math.floor(fraction * size));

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
    const atCell = marks.filter(({ at }) => markCell(at, size) === cell);
    const mark = atCell.at(-1);
    spans.push(
      mark
        ? span(atCell.length > 1 ? "╫" : "┃", mark.style, "bold")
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
  // The rows the frame should fit, when known. A short frame reserves a
  // title and count for each section before allocating detail rows.
  height?: number;
  colour: boolean;
  pollSeconds: number;
};

// Tight sections arrange provider holds, recent activity and owner waits
// side by side where the width allows.
type Layout = FrameOptions & {
  compact: boolean;
  tight: boolean;
  singleLine: boolean;
};

type RepositoryRows = { repository: string; rows: Line[] }[];

// A section's title line: its title, any count and notes, then a rule.
function section(
  title: string,
  count: string,
  width: number,
  notes: Span[] = [],
): Line {
  const head = [
    span(title, "bold"),
    ...(count ? [span(`  ${count}`, "bold", "cyan")] : []),
    ...notes,
  ];
  return withRule(head, width);
}

function withRule(head: Line, width: number): Line {
  return [
    ...head,
    span(` ${"─".repeat(Math.max(0, width - lineCells(head) - 1))}`, "dim"),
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
const besideName = (nameWidth: number, width: number) =>
  nameWidth + 4 <= width * 0.4;
function byRepository(
  entries: RepositoryRows,
  width: number,
  nameWidth: number,
  stacked = false,
  gap = 2,
): Line[] {
  const inline = !stacked && besideName(nameWidth, width);
  return entries.flatMap(({ repository, rows }) =>
    inline
      ? rows.map((row, index) => [
          span(
            `  ${column(index === 0 ? repository : "", nameWidth)}${" ".repeat(gap)}`,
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
  options: Layout,
): Line[] {
  if (runs.state === "unavailable")
    return [
      section("RUNNING", options.singleLine ? "?" : "", options.width),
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
  // Compact rows sit beside their repository's name, without the time bar,
  // when the name leaves the row room.
  const labelWidth = nameWidth(names);
  const inline = options.compact && besideName(labelWidth, width);
  const runNameGap = 1;
  const rowWidth = inline
    ? width - labelWidth - 2 - runNameGap
    : width - stackedIndent;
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
        ? own.flatMap((run) =>
            runRows(
              run,
              now,
              rowWidth,
              timingWidth,
              !inline,
              options.singleLine,
            ),
          )
        : [[span("idle", "dim")]],
    };
  });
  const active = runs.value.filter(({ phase }) => phase !== "exited").length;
  return [
    section("RUNNING", String(active), width),
    ...byRepository(lines, width, labelWidth, !inline, runNameGap),
  ];
}

// A run's state as its row shows it: a glyph, how far it is through its time
// limit, and its timing words, which name any state its colour marks.
function runState(run: ViewRun, now: Date) {
  const started = Date.parse(run.startedAt);
  const limit = Date.parse(run.limitAt) - started;
  const elapsed = duration(now.getTime() - started);
  const fraction = limit > 0 ? (now.getTime() - started) / limit : 1;
  const overdue = isOverdue(run, now);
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

// Align the columns when they fit. In a narrower row, make room for the
// provider and model by giving up padding, the bar and then effort.
function runRows(
  run: ViewRun,
  now: Date,
  width: number,
  timingWidth: number,
  withBar: boolean,
  singleLine: boolean,
): Line[] {
  const { glyph, style, timing, fraction, fill } = runState(run, now);
  const model =
    run.model.state === "known"
      ? `${run.model.value.provider}/${run.model.value.model}`
      : "model unavailable";
  const route =
    run.model.state === "known" ? `${model}@${run.model.value.effort}` : model;
  const modelStyle: Style[] = run.model.state === "known" ? [] : ["yellow"];
  const issue = `#${run.issue}`;
  const marker = span(`${glyph} `, style, "bold");
  const kindWidth = Math.max(10, cells(run.runKind) + 1);
  const issueWidth = Math.max(6, cells(issue) + 1);
  const room = Math.min(
    44,
    width - (2 + kindWidth + issueWidth + 1 + (withBar ? 11 : 0) + timingWidth),
  );
  if (cells(route) <= room)
    return [
      [
        marker,
        span(pad(run.runKind, kindWidth)),
        span(pad(issue, issueWidth), "bold"),
        span(column(route, room), ...modelStyle),
        span(" "),
        ...(withBar ? [...bar(fraction, 8, fill), span(" ")] : []),
        ...timing,
      ],
    ];
  const prefix = [marker, span(`${run.runKind} `), span(issue, "bold")];
  const modelRoom = width - lineCells(prefix) - lineCells(timing) - 2;
  if (cells(model) > modelRoom) {
    if (singleLine) {
      return [
        [
          ...prefix,
          span(" "),
          ...timing,
          span(" "),
          span(model, ...modelStyle),
        ],
      ];
    }
    return [
      [...prefix, span(" "), ...timing],
      [span("  "), span(route, ...modelStyle)],
    ];
  }
  return [
    [
      ...prefix,
      span(" "),
      span(cells(route) <= modelRoom ? route : model, ...modelStyle),
      span(" "),
      ...timing,
    ],
  ];
}

const nameWidth = (names: string[]) =>
  Math.min(32, Math.max(8, ...names.map(cells)));

function queue(observed: Observed, options: Layout): Line[] {
  const { budget, view } = observed;
  const { now, width, compact } = options;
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
              ` · implement cap ${implement.running}/${implement.limit} full`,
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
      return { repository, rows: [[span("0 ready now", "dim"), ...pause]] };
    const oldest = items[0]!;
    return {
      repository,
      rows: [
        [
          span("■".repeat(Math.min(items.length, 12)), "cyan"),
          span(items.length > 12 ? "+ " : " ", "cyan"),
          span(`${items.length} ready now`, "bold"),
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
      `host ${host.implement.running ?? "?"}/${host.implement.limit} ${host.implement.free === 0 ? "full" : "in use"}`,
    repositories[0]?.implement.limit != null &&
      `${repositories[0].implement.limit} per repository`,
  ].filter((part): part is string => typeof part === "string");
  // A compact frame puts the cap in the section's title line, where its
  // `full` says what the slot note would.
  const cap = (label: string): Span[] => [
    span(label, "dim"),
    span(
      limits.join(" · "),
      ...((host.implement.free === 0 ? ["yellow"] : []) as Style[]),
    ),
  ];
  return [
    section(
      "READY QUEUE",
      total || (options.singleLine ? "?" : ""),
      width,
      compact && limits.length ? cap("  implement cap ") : [],
    ),
    ...byRepository(
      lines,
      width,
      nameWidth(view.repositories.map(({ repository }) => repository)),
    ),
    ...(limits.length && !compact
      ? [
          [
            ...cap("  implement cap  "),
            ...(host.implement.free === 0
              ? [span(" · pickups wait for a slot", "yellow")]
              : []),
          ],
        ]
      : []),
  ];
}

type BudgetProvider = LaunchBudget["providers"][number];

function providers(budget: LaunchBudget, options: Layout): Line[] {
  const { width, compact } = options;
  const names = budget.providers.map(({ provider }) => provider);
  // Every provider's usage bar starts in the same column.
  const slotWidth = Math.max(
    ...budget.providers.map(({ cap, running }) =>
      cells(slotText(cap, running, compact)),
    ),
  );
  return [
    section("PROVIDERS", options.singleLine ? String(names.length) : "", width),
    ...budget.providers.flatMap((provider) =>
      providerLines(provider, nameWidth(names), slotWidth, options),
    ),
  ];
}

// A provider's slots: a pip per slot up to eight, then running against cap.
// A compact frame says `full` there instead of a line of its own.
const pipLimit = 8;
const slotWord = (cap: number, running: number | null, compact: boolean) =>
  compact && running !== null && running >= cap ? " full" : " running";
const slotText = (cap: number, running: number | null, compact: boolean) =>
  `${cap <= pipLimit && running !== null ? `${"●".repeat(cap)} ` : ""}${running ?? "?"}/${cap}${slotWord(cap, running, compact)}`;

function providerLines(
  provider: BudgetProvider,
  nameWidth: number,
  slotWidth: number,
  { now, width, compact, tight }: Layout,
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
    span(
      pad(
        slotWord(cap, running, compact),
        cells(slotWord(cap, running, compact)) +
          1 +
          slotWidth -
          cells(slotText(cap, running, compact)),
      ),
      full && compact ? "yellow" : "dim",
    ),
  ];
  const { drainThreshold, pauseThreshold, effectiveDrainThreshold } =
    provider.thresholds;
  const drain = effectiveDrainThreshold ?? drainThreshold;
  const usageBarSize = 20;
  const overlap =
    provider.usage.state === "known" &&
    drain !== null &&
    pauseThreshold !== null &&
    markCell(drain / 100, usageBarSize) ===
      markCell(pauseThreshold / 100, usageBarSize);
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
            ...bar(used / 100, usageBarSize, fill, [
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
  // In a compact bar, a shared mark needs both numeric labels.
  if (thresholds.length && (!compact || overlap))
    lines.push([
      span(" ".repeat(nameWidth + 4)),
      span(`thresholds ${thresholds.join(" · ")}`, "dim"),
    ]);
  const { ownerHold, usageHold } = provider;
  const ownerSince = ownerHold
    ? `${clock(ownerHold.since, now)}${ownerHold.used === null ? "" : ` at ${ownerHold.used}%`}`
    : "";
  const usagePercent = usageHold ? `${Math.round(usageHold.used)}%` : "";
  const usageStarted = usageHold ? clock(usageHold.since, now) : "";
  const usageUntil = usageHold ? clock(usageHold.until, now) : "";
  const pairedHolds =
    tight && ownerHold && usageHold
      ? [
          span("    "),
          span(`✕ owner hold ${ownerSince} (resume)`, "red"),
          span(" · ", "dim"),
          span(
            `■ usage hold ${usagePercent} ${usageStarted} until ${usageUntil}`,
            "yellow",
          ),
        ]
      : null;
  if (pairedHolds && lineCells(pairedHolds) <= width) {
    lines.push(pairedHolds);
  } else {
    if (ownerHold)
      detail(
        "✕",
        "red",
        `owner hold since ${ownerSince}`,
        "needs an owner resume",
      );
    if (usageHold)
      detail(
        "■",
        "yellow",
        `usage hold at ${usagePercent} since ${usageStarted}`,
        `holds new claims until ${usageUntil}`,
      );
  }
  if (
    !usageHold &&
    (provider.reason === "pause-threshold" ||
      provider.reason === "drain-threshold")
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
  if (full && !compact)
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

function activity(observed: Observed, options: Layout): Line[] {
  const { budget, view } = observed;
  const { now, width, compact, tight, singleLine } = options;
  // A compact frame runs a repository's three marks together, without
  // their clock times, onto as few lines as the width allows.
  const names = view.repositories.map(({ repository }) => repository);
  const room = besideName(nameWidth(names), width)
    ? width - nameWidth(names) - 4
    : width - stackedIndent;
  const short = (
    verb: string,
    fact: Fact<{ at: string; issue: number; runKind: string } | null>,
  ): Span[] =>
    fact.state === "unavailable"
      ? [span(`${verb} `, "dim"), span("unavailable", "yellow")]
      : fact.value === null
        ? [span(`${verb} `, "dim"), span("none", "dim")]
        : [
            span(`${verb} `),
            span(`#${fact.value.issue}`, "bold"),
            span(` ${fact.value.runKind}`),
            span(` ${since(fact.value.at, now)} ago`, "dim"),
          ];
  const flowed = (parts: Span[][]): Line[] => {
    const rows: Line[] = [];
    for (const part of parts) {
      const current = rows.at(-1);
      if (current && lineCells(current) + 3 + lineCells(part) <= room)
        current.push(span(" · ", "dim"), ...part);
      else rows.push([...part]);
    }
    return rows;
  };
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
  const entries = view.repositories.map(({ repository, lastClaim }) => {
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
    type Mark = Fact<{ at: string; issue: number; runKind: string } | null>;
    const marks: [string, Mark][] = [
      ["claimed", lastClaim],
      [
        "published",
        health.state === "known"
          ? { state: "known" as const, value: health.value!.lastPublication }
          : health,
      ],
      [
        "settled",
        health.state === "known"
          ? { state: "known" as const, value: health.value!.lastSettlement }
          : health,
      ],
    ];
    return { repository, marks };
  });
  const marks = entries.flatMap(({ marks }) => marks.map(([, fact]) => fact));
  const recorded = marks.filter((fact) => fact.state === "known");
  const count = recorded.filter(({ value }) => value !== null).length;
  const activityCount =
    recorded.length === marks.length
      ? String(count)
      : count
        ? `${count}+`
        : "?";
  if (tight && !singleLine && entries.length) {
    const title = "RECENT ACTIVITY";
    const fields = entries[0]!.marks.map(([verb]) => verb);
    const rows = entries.map(({ repository, marks }) => [
      span(`  ${repository}`, "bold"),
      ...marks.map(([, fact]) =>
        fact.state === "unavailable"
          ? span("unavailable", "yellow")
          : fact.value === null
            ? span("none", "dim")
            : span(
                `#${fact.value.issue} ${fact.value.runKind} ${clock(fact.value.at, now)}`,
              ),
      ),
    ]);
    const columns = [
      Math.max(cells(title), ...rows.map((row) => cells(row[0]!.text))),
      ...fields.map((field, index) =>
        Math.max(
          cells(field),
          ...rows.map((row) => cells(row[index + 1]!.text)),
        ),
      ),
    ];
    const columnWidth = columns.reduce((total, column) => total + column, 0);
    const gap = columnWidth + 6 <= width ? 2 : 1;
    if (columnWidth + 3 * gap <= width) {
      const aligned = (row: Span[]): Line =>
        row.flatMap((part, index) =>
          index === row.length - 1
            ? [part]
            : [
                part,
                span(" ".repeat(columns[index]! - cells(part.text) + gap)),
              ],
        );
      const head = aligned([
        span(title, "bold"),
        ...fields.map((field) => span(field, "dim")),
      ]);
      return [head, ...rows.map(aligned)];
    }
  }
  return [
    section("RECENT ACTIVITY", singleLine ? activityCount : "", width),
    ...byRepository(
      entries.map(({ repository, marks }) => ({
        repository,
        rows:
          compact && !singleLine
            ? flowed(marks.map(([verb, fact]) => short(verb, fact)))
            : marks.map(([verb, fact]) => mark(verb, fact)),
      })),
      width,
      nameWidth(names),
    ),
  ];
}

// Let the other problems wrap beside a column of complete issue links.
function wrapProblem(line: Line, width: number): Line[] {
  const rows: Line[] = [];
  let current: Line = [];
  let space: Span[] = [];
  for (const { text, styles } of line) {
    for (const part of text.match(/\s+|\S+/g) ?? []) {
      const piece = { text: part, styles };
      if (/^\s/u.test(part)) {
        space.push(piece);
        continue;
      }
      if (
        current.length &&
        lineCells(current) + lineCells(space) + cells(part) > width
      ) {
        rows.push(current);
        current = cells(part) + 2 <= width ? [span("  ")] : [];
        space = [];
      }
      current.push(...space, piece);
      space = [];
    }
  }
  return [...rows, current];
}

function problems(observed: Observed, options: Layout): Line[] {
  const { budget, view } = observed;
  const { now, width, compact, tight, singleLine } = options;
  const links =
    tight && !singleLine
      ? budget.health.repositories.flatMap(({ repository, ownerWaits }) =>
          (ownerWaits?.issues ?? []).map(({ number, url }) => [
            ...(url.endsWith(`/${repository}/issues/${number}`) ||
            url.endsWith(`/${repository}/pull/${number}`)
              ? []
              : [span(`${repository}#${number} `, "bold")]),
            span(url, "cyan"),
          ]),
        )
      : [];
  const problemWidth = width - Math.max(0, ...links.map(lineCells)) - 2;
  const sideBySide = links.length > 1 && problemWidth >= 24;
  // Long links can leave room for a repository name but little else.
  const narrow = sideBySide && problemWidth < 32;
  const lines: Line[] = [];
  let count = 0;
  const problem = (glyph: string, style: Style, ...rest: Span[]) => {
    count++;
    lines.push([span(`  ${glyph} `, style, "bold"), ...rest]);
  };
  // Detail under a problem, wrapped to the width, at most three lines, or
  // one in a compact frame.
  const detail = (text: string, ...applied: Style[]) => {
    if (compact) {
      lines.push([span("      "), span(text, ...applied)]);
      return;
    }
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
      const time = clock(pass.failingSince, now);
      const age = since(pass.failingSince, now);
      problem(
        "✕",
        "red",
        span(repository, "bold"),
        span(
          narrow
            ? ` failing ${time} (${age})`
            : ` pass failing since ${time} (${age})`,
          "red",
        ),
      );
      if (pass.failure) {
        // The heading already names the repository. In a compact frame keep
        // the issue, failed action and cause from the host's failure message.
        const waiting = ` failed, so ${repository} waits for the next pass: `;
        const reasonAt = pass.failure.indexOf(waiting);
        const failure =
          compact &&
          reasonAt !== -1 &&
          pass.failure.startsWith(`${repository}#`)
            ? `${pass.failure.slice(repository.length, reasonAt)} failed: ${pass.failure.slice(reasonAt + waiting.length)}`
            : pass.failure;
        detail(failure, "dim");
      }
    }
  // Overdue as of this frame, as running work shows it: the observation's
  // own list ages between reads. Unavailable runs are a problem below.
  for (const run of view.runs.state === "known"
    ? overdueRuns(view.runs.value, now)
    : []) {
    const age = since(run.limitAt, now);
    problem(
      "▲",
      "red",
      ...(narrow
        ? [
            span(`#${run.issue}`, "bold"),
            span(` ${run.runKind} overdue ${age}`, "red"),
            span(` ${run.repository}`, "bold"),
          ]
        : [
            span(`${run.repository}#${run.issue}`, "bold"),
            span(` ${run.runKind} overdue by ${age}`, "red"),
          ]),
      ...(!narrow
        ? [span(` · limit ${clock(run.limitAt, now)} · ${run.phase}`, "dim")]
        : []),
    );
  }
  for (const { repository, ownerWaits } of budget.health.repositories) {
    const issues = ownerWaits?.issues ?? [];
    if (tight && !singleLine) {
      count += issues.length;
      continue;
    }
    for (const issue of issues) {
      if (singleLine) {
        problem(
          "?",
          "yellow",
          span("owner wait ", "yellow"),
          span(issue.url, "cyan"),
          span(` · ${issue.title}`, "dim"),
        );
        continue;
      }
      problem(
        "?",
        "yellow",
        span(`${repository}#${issue.number}`, "bold"),
        span(" waits on the owner", "yellow"),
        // A compact frame keeps the title beside the issue.
        ...(compact ? [span(` · ${issue.title}`)] : []),
      );
      if (!compact) detail(issue.title);
      lines.push([span("      "), span(issue.url, "cyan")]);
    }
  }
  for (const provider of budget.providers)
    if (provider.ownerHold)
      problem(
        "?",
        "yellow",
        span(provider.provider, "bold"),
        span(narrow ? " owner hold" : " waits on the owner's resume", "yellow"),
        ...(!narrow
          ? [
              span(
                ` · owner hold since ${clock(provider.ownerHold.since, now)}`,
                "dim",
              ),
            ]
          : []),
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
  // Unavailable observations and the reader's problems with ones it still
  // reports, such as expired cached usage, one problem per cause, naming each
  // fact it affects and where.
  const causes = new Map<string, Map<string, string[]>>();
  const note = (cause: string, subject: string, where: string | null) => {
    const subjects = causes.get(cause) ?? new Map<string, string[]>();
    subjects.set(subject, [
      ...(subjects.get(subject) ?? []),
      ...(where ? [where] : []),
    ]);
    causes.set(cause, subjects);
  };
  const observation = (
    subject: string,
    where: string | null,
    seen: Pick<Observation, "state" | "problem" | "source">,
  ) => {
    if (seen.state === "unavailable")
      note(
        `unavailable: ${seen.source}: ${seen.problem ?? "unavailable"}`,
        subject,
        where,
      );
    else if (seen.problem)
      note(`reader problem: ${seen.source}: ${seen.problem}`, subject, where);
    return seen.state === "unavailable" || Boolean(seen.problem);
  };
  observation("capacity", null, budget.capacity.observation);
  observation("coverage", null, budget.coverage.observation);
  observation("health", null, budget.health.observation);
  observation("model admissions", null, budget.modelAdvice.observation);
  for (const provider of budget.providers) {
    const explained = Object.entries(provider.observations)
      .map(([kind, seen]) =>
        observation(`provider ${kind}`, provider.provider, seen),
      )
      .some(Boolean);
    // A fact the provider row shows as unknown is a problem even when no
    // observation names why.
    const unknown = [
      provider.usage.state !== "known" && "usage",
      provider.running === null && "running",
      provider.claimsHeld === null && "claims held",
    ].filter((fact): fact is string => typeof fact === "string");
    if (!explained)
      for (const fact of unknown)
        note(
          "unknown: no observation records it",
          `provider ${fact}`,
          provider.provider,
        );
  }
  const fact = (subject: string, where: string | null, value: Fact<unknown>) =>
    value.state === "unavailable" &&
    observation(subject, where, {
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
    const split = cause.indexOf(": ");
    problem(
      "!",
      "yellow",
      span(cause.slice(0, split + 2), "yellow"),
      span(cause.slice(split + 2)),
    );
    detail(
      [...subjects]
        .map(([subject, places]) =>
          places.length ? `${subject} (${places.join(", ")})` : subject,
        )
        .join(" · "),
      "dim",
    );
  }
  const stacked = [
    section("PROBLEMS", String(count), width),
    ...lines,
    ...(links.length
      ? [
          [span("  OWNER WAITS", "bold")],
          ...links.map((link) => [span("  "), ...link]),
        ]
      : []),
  ];
  if (!count)
    stacked.push([span("  ✓ ", "green", "bold"), span("none", "green")]);
  if (sideBySide) {
    const heading = section("PROBLEMS", String(count), problemWidth);
    const wrapped = lines.flatMap((line) => wrapProblem(line, problemWidth));
    if (
      Math.max(wrapped.length, links.length) + 1 <= stacked.length &&
      wrapped.every((line) => lineCells(line) <= problemWidth)
    ) {
      return [
        [...heading, span("  "), span("OWNER WAITS", "bold")],
        ...Array.from(
          { length: Math.max(wrapped.length, links.length) },
          (_, index) => {
            const line = wrapped[index] ?? [];
            const link = links[index];
            return link
              ? [
                  ...line,
                  span(" ".repeat(problemWidth - lineCells(line) + 2)),
                  ...link,
                ]
              : line;
          },
        ),
      ];
    }
  }
  return stacked;
}

// Reserve all section headings and give the rest to live details in the
// owner's priority order. The display order still groups work and its queue.
function within(
  sections: Line[][],
  rows: number,
  width: number,
): Line[][] | null {
  let left = rows - sections.length;
  if (left < 0) return null;
  const priority = [0, 2, 1, 3, 4]; // runs, providers, queue, activity, problems
  const fitted = sections.slice();
  for (const index of priority) {
    const [heading, ...details] = sections[index]!;
    const keep = Math.min(left, details.length);
    left -= keep;
    const hidden = details.length - keep;
    fitted[index] = [
      hidden
        ? withRule(
            [
              ...heading!.slice(0, 2),
              span(` (+${hidden} more)`, "dim"),
              ...heading!.slice(2, -1),
            ],
            width,
          )
        : heading!,
      ...details.slice(0, keep),
    ];
  }
  return fitted;
}

// The observation's frame: a header with its time and age, then running
// work, the ready queue, provider capacity, recent activity and problems.
// Seam (deferred): human rendering of the status observation; consumers: 1 (watch); extract at 3.
export function renderFrame(observed: Observed, options: FrameOptions): string {
  const width = Math.max(20, Math.floor(options.width));
  const { budget, view } = observed;
  const { now, height } = options;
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
  const footer: Line = [
    span("read-only · ", "dim"),
    span(`rendered ${now.toISOString().slice(11, 19)}Z`, "dim"),
    span(" · Ctrl-C quits", "dim"),
  ];
  const sections = (
    compact: boolean,
    tight: boolean,
    singleLine = false,
  ): Line[][] => {
    const layout: Layout = { ...options, width, compact, tight, singleLine };
    return [
      running(
        view.runs,
        view.repositories.map(({ repository }) => repository),
        layout,
      ),
      queue(observed, layout),
      providers(budget, layout),
      activity(observed, layout),
      problems(observed, layout),
    ];
  };
  // Each density's sections, built only when a layout first needs them.
  const once = (make: () => Line[][]) => {
    let made: Line[][] | undefined;
    return () => (made ??= make());
  };
  const full = once(() => sections(false, false));
  const compact = once(() => sections(true, false));
  const tight = once(() => sections(true, true));
  // From the roomiest layout to the tightest, the first that fits.
  const spaced = (parts: Line[][]) => parts.flatMap((lines) => [[], ...lines]);
  const counted = () => {
    const cut = within(
      sections(true, true, true),
      (height ?? 0) - header.length,
      width,
    );
    return cut && [...header, ...cut.flat()];
  };
  const layouts: (() => Line[] | null)[] = [
    () => [...header, ...spaced(full()), [], footer],
    () => [...header, ...full().flat(), footer],
    () => [...header, ...full().flat()],
    () => [...header, ...spaced(compact()), [], footer],
    () => [...header, ...spaced(compact())],
    () => [...header, ...compact().flat()],
    () => [...header, ...spaced(tight())],
    () => [...header, ...tight().flat()],
    counted,
  ];
  if (height !== undefined && height <= 24 && height >= header.length + 5)
    layouts.unshift(counted);
  let lines: Line[] = [];
  for (const layout of layouts) {
    const next = layout();
    if (!next) break;
    lines = next;
    if (height === undefined || lines.length <= height) break;
  }
  return lines.map((line) => emit(fit(line, width), options.colour)).join("\n");
}
