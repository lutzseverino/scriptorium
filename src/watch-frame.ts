import {
  isOverdue,
  overdueRuns,
  type Fact,
  type Observation,
  type Observed,
} from "./status-command.ts";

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

// Render control and bidi characters as visible text before measuring.
function printable(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (character) => {
      const code = character.charCodeAt(0);
      if (code < 32) return String.fromCharCode(0x2400 + code);
      return code === 127 ? "␡" : "�";
    },
  );
}

const span = (text: string, ...applied: Style[]): Span => ({
  text: printable(text),
  styles: applied,
});

// Wide East Asian and emoji characters take two terminal cells.
const wide =
  /[\p{Emoji_Presentation}\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;
const zeroWidth = /[\p{Mn}\p{Me}\u200b-\u200f\u2060]/u;
const pictograph = /\p{Extended_Pictographic}/u;

function cellWidth(character: string, previous: string): number {
  if (
    character === "\ufe0f" &&
    pictograph.test(previous) &&
    !wide.test(previous)
  )
    return 1;
  if (zeroWidth.test(character)) return 0;
  return wide.test(character) ? 2 : 1;
}

function cells(text: string): number {
  let total = 0;
  let previous = "";
  for (const character of text) {
    total += cellWidth(character, previous);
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
      const size = cellWidth(character, previous);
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
  return line
    .map(({ text, styles: applied }) =>
      colour && applied.length && text
        ? `\x1b[${applied.map((style) => styles[style]).join(";")}m${text}\x1b[0m`
        : text,
    )
    .join("");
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

type Section = {
  title: string;
  count: string | number;
  rows: Line[];
  note?: string;
};
type Budget = Observed["budget"];
const row = (text: string, ...style: Style[]): Line => [
  span(`  ${text}`, ...style),
];
const unavailable = (problem: string) => `unavailable: ${problem}`;
const tally = (count: number, complete: boolean) =>
  complete ? String(count) : count ? `${count}+` : "?";

function running({ view }: Observed, now: Date): Section {
  const section = { title: "RUNNING", count: "?", rows: [] as Line[] };
  if (view.runs.state === "unavailable") {
    section.rows.push(row(unavailable(view.runs.problem), "yellow"));
    return section;
  }
  const runs = view.runs.value;
  const repositories = new Set([
    ...view.repositories.map(({ repository }) => repository),
    ...runs.map(({ repository }) => repository),
  ]);
  for (const repository of repositories) {
    const own = runs
      .filter((run) => run.repository === repository)
      .sort(
        (a, b) =>
          Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
          a.issue - b.issue,
      );
    if (!own.length) section.rows.push(row(`${repository}  idle`, "dim"));
    for (const run of own) {
      const elapsed = since(run.startedAt, now);
      const model = run.model.state === "known" ? run.model.value : null;
      const route = model
        ? `${model.provider}/${model.model}`
        : "model unavailable";
      const overdue = isOverdue(run, now);
      const pending = run.resultPosted ? "settling" : "publishing";
      const limit = duration(
        Date.parse(run.limitAt) - Date.parse(run.startedAt),
      );
      const phase = {
        running: `of ${limit}`,
        stopping: "stopping",
        exited: pending,
      };
      const colours = {
        running: "green",
        stopping: "yellow",
        exited: "dim",
      } as const;
      const glyphs = { running: "●", stopping: "◐", exited: "○" };
      const timing = `${elapsed} ${overdue ? "OVERDUE" : phase[run.phase]}`;
      const effort = model ? ` · ${model.effort}` : "";
      section.rows.push([
        span(` ${repository} `, "bold"),
        span(
          overdue ? "▲ " : `${glyphs[run.phase]} `,
          overdue ? "red" : colours[run.phase],
        ),
        span(`${run.runKind} #${run.issue} ${route} `),
        span(timing, overdue ? "red" : colours[run.phase]),
        span(effort, "dim"),
      ]);
    }
  }
  section.count = String(runs.filter(({ phase }) => phase !== "exited").length);
  return section;
}

function queue({ budget, view }: Observed, now: Date): Section {
  let count = 0;
  let complete = true;
  const rows = view.repositories.map(({ repository, readyQueue }) => {
    const paused = budget.coverage.repositories.find(
      (entry) => entry.repository === repository,
    )?.paused;
    const cap = budget.capacity.repositories.find(
      (entry) => entry.repository === repository,
    )?.implement;
    const label = span(`  ${repository}  `, "bold");
    const notes: Span[] = [];
    if (cap?.limit != null && cap.free === 0)
      notes.push(
        span(` · implement cap ${cap.running}/${cap.limit} full`, "yellow"),
      );
    if (paused)
      notes.push(
        span(` · paused (${paused.cause}): ${paused.reason}`, "yellow"),
      );
    if (readyQueue.state === "unavailable") {
      complete = false;
      return [label, span(unavailable(readyQueue.problem), "yellow"), ...notes];
    }
    const items = readyQueue.value;
    count += items.length;
    const oldest = items[0];
    const wait = oldest
      ? ` · oldest #${oldest.issue} waiting ${since(oldest.readySince, now)}`
      : "";
    return [
      label,
      span(`${items.length} ready now`, oldest ? "cyan" : "dim"),
      span(wait),
      ...notes,
    ];
  });
  const { host, repositories } = budget.capacity;
  const cap = host.implement;
  const perRepo = repositories[0]?.implement.limit;
  const note =
    cap.limit === null
      ? undefined
      : `implement cap host ${cap.running ?? "?"}/${cap.limit}${cap.free === 0 ? " full" : ""}${perRepo == null ? "" : ` · ${perRepo} per repository`}`;
  return { title: "READY QUEUE", count: tally(count, complete), rows, note };
}

function providers(budget: Budget, now: Date): Section {
  const rows: Line[] = [];
  for (const provider of budget.providers) {
    const { cap, running, ownerHold, usageHold, reserve, thresholds } =
      provider;
    const full = running !== null && running >= cap;
    const drain =
      thresholds.effectiveDrainThreshold ?? thresholds.drainThreshold;
    const pause = thresholds.pauseThreshold;
    const line = [
      span(`  ${provider.provider}  `, "bold"),
      span(
        `${running ?? "?"}/${cap}${full ? " full" : ""} `,
        full ? "yellow" : "bold",
      ),
    ];
    const barSize = 12;
    const at = (threshold: number | null) =>
      threshold === null
        ? -1
        : Math.min(barSize - 1, Math.floor((threshold * barSize) / 100));
    const drainCell = at(drain);
    const pauseCell = at(pause);
    const labels = `${drain === null ? "" : ` · drain ${drain}%`}${pause === null ? "" : ` · pause ${pause}%`}`;
    if (provider.usage.state === "known") {
      const { used, reset } = provider.usage.reading;
      const fill =
        pause !== null && used >= pause
          ? "red"
          : drain !== null && used >= drain
            ? "yellow"
            : "green";
      line.push(span("▕", "dim"));
      const filled = Math.round((used * barSize) / 100);
      for (let cell = 0; cell < barSize; cell++) {
        if (cell === pauseCell)
          line.push(span(cell === drainCell ? "╫" : "┃", "red"));
        else if (cell === drainCell) line.push(span("┃", "yellow"));
        else line.push(cell < filled ? span("█", fill) : span("░", "dim"));
      }
      line.push(
        span("▏", "dim"),
        span(` ${Math.round(used)}% used`, fill, "bold"),
      );
      line.push(
        span(labels + (reset ? ` · resets ${clock(reset, now)}` : ""), "dim"),
      );
    } else line.push(span("usage unknown", "yellow"), span(labels, "dim"));
    rows.push(line);
    const detail = (text: string, style: Style) =>
      rows.push(row(`${provider.provider} ${text}`, style));
    if (ownerHold) {
      const used = ownerHold.used === null ? "" : ` at ${ownerHold.used}%`;
      detail(
        `✕ owner hold since ${clock(ownerHold.since, now)}${used} · resume required`,
        "red",
      );
    }
    if (usageHold)
      detail(
        `■ usage hold at ${Math.round(usageHold.used)}% since ${clock(usageHold.since, now)} until ${clock(usageHold.until, now)}`,
        "yellow",
      );
    else if (
      provider.reason === "pause-threshold" ||
      provider.reason === "drain-threshold"
    )
      detail(
        `■ ${provider.reason} holds claims · waits for usage to fall`,
        "yellow",
      );
    if (reserve)
      detail(
        `↑ reserve raises drain to ${reserve.drainThreshold}% until ${reserve.until ? clock(reserve.until, now) : "reset"}`,
        "cyan",
      );
    if (provider.claimsHeld === null)
      detail("? whether claims are held is unavailable", "yellow");
  }
  return { title: "PROVIDERS", count: budget.providers.length, rows };
}

function activity({ budget, view }: Observed, now: Date): Section {
  let count = 0;
  let complete = true;
  const rows = view.repositories.flatMap(({ repository, lastClaim }) => {
    const pass = budget.health.repositories.find(
      (entry) => entry.repository === repository,
    )?.pass;
    const claim = lastClaim.state === "known" ? lastClaim.value : undefined;
    const marks = {
      claimed: claim,
      published: pass?.lastPublication,
      settled: pass?.lastSettlement,
    };
    return Object.entries(marks).map(([label, mark]) => {
      const prefix = `${repository}  ${label} `;
      if (mark === undefined) {
        complete = false;
        const problem =
          label === "claimed" && lastClaim.state === "unavailable"
            ? lastClaim.problem
            : (budget.health.observation.problem ?? "no pass health");
        return row(prefix + unavailable(problem), "yellow");
      }
      if (mark === null) return row(prefix + "none", "dim");
      count++;
      return row(
        `${prefix}#${mark.issue} ${mark.runKind} ${clock(mark.at, now)} · ${since(mark.at, now)} ago`,
      );
    });
  });
  return { title: "RECENT ACTIVITY", count: tally(count, complete), rows };
}

function problems({ budget, view }: Observed, now: Date): Section {
  const rows: Line[] = [];
  let count = 0;
  const add = (text: string, style: Style) => {
    count++;
    rows.push(row(text, style));
  };
  for (const { repository, pass } of budget.health.repositories) {
    if (!pass?.failingSince) continue;
    add(
      `✕ ${repository} pass failing since ${clock(pass.failingSince, now)} (${since(pass.failingSince, now)})`,
      "red",
    );
    if (pass.failure) {
      const retry = ` failed, so ${repository} waits for the next pass: `;
      const reason =
        pass.failure.startsWith(`${repository}#`) &&
        pass.failure.includes(retry)
          ? pass.failure.slice(repository.length).replace(retry, " failed: ")
          : pass.failure;
      rows.push(row(`    ${reason}`, "dim"));
    }
  }
  if (view.runs.state === "known")
    for (const run of overdueRuns(view.runs.value, now))
      add(
        `▲ ${run.repository}#${run.issue} ${run.runKind} overdue by ${since(run.limitAt, now)} · limit ${clock(run.limitAt, now)}`,
        "red",
      );
  for (const { provider, ownerHold } of budget.providers)
    if (ownerHold) add(`? ${provider} waits on the owner's resume`, "yellow");
  if (budget.credentials.health !== "healthy") {
    add(`? credentials ${budget.credentials.health}`, "yellow");
    for (const text of budget.credentials.problems)
      rows.push(row(`    ${text}`, "dim"));
  }
  for (const { ownerWaits } of budget.health.repositories)
    for (const issue of ownerWaits?.issues ?? [])
      add(`? owner wait ${issue.url} · ${issue.title}`, "yellow");

  const causes = new Map<string, Set<string>>();
  const note = (cause: string, subject: string) => {
    const subjects = causes.get(cause) ?? new Set<string>();
    subjects.add(subject);
    causes.set(cause, subjects);
  };
  const observe = (subject: string, seen: Observation) => {
    const prefix =
      seen.state === "unavailable" ? "unavailable" : "reader problem";
    if (seen.state === "unavailable" || seen.problem)
      note(
        `${prefix}: ${seen.source}: ${seen.problem ?? "unknown cause"}`,
        subject,
      );
  };
  for (const [subject, seen] of Object.entries({
    capacity: budget.capacity.observation,
    coverage: budget.coverage.observation,
    health: budget.health.observation,
    "model admissions": budget.modelAdvice.observation,
  }))
    observe(subject, seen);
  for (const provider of budget.providers) {
    for (const [kind, seen] of Object.entries(provider.observations))
      observe(`${provider.provider} ${kind}`, seen);
    const unknown = [
      provider.usage.state !== "known" && "usage",
      provider.running === null && "running",
      provider.claimsHeld === null && "claims held",
    ].filter(Boolean);
    const explained = Object.values(provider.observations).some(
      (seen) => seen.state === "unavailable" || seen.problem,
    );
    if (unknown.length && !explained)
      note(
        "unknown: no observation records it",
        `${provider.provider} ${unknown.join(", ")}`,
      );
  }
  const fact = (subject: string, value: Fact<unknown>) => {
    if (value.state === "unavailable")
      note(`unavailable: status.json: ${value.problem}`, subject);
  };
  fact("running work", view.runs);
  if (view.runs.state === "known")
    for (const run of view.runs.value)
      fact(`model ${run.repository}#${run.issue}`, run.model);
  for (const entry of view.repositories) {
    fact(`queue ${entry.repository}`, entry.readyQueue);
    fact(`claim ${entry.repository}`, entry.lastClaim);
  }
  for (const [cause, subjects] of causes)
    add(`! ${cause} · ${[...subjects].join(", ")}`, "yellow");
  if (!count) rows.push(row("✓ none", "green"));
  return { title: "PROBLEMS", count, rows };
}

export type FrameObservation = Observed | { problem: string; at: Date };

type FrameOptions = {
  now: Date;
  width: number;
  height?: number;
  colour: boolean;
  pollSeconds: number;
};

// Seam (deferred): human rendering of the status observation; consumers: 1 (watch); extract at 3.
export function renderFrame(
  observed: FrameObservation,
  { now, width, height = Infinity, colour, pollSeconds }: FrameOptions,
): string {
  const render = (line: Line) => emit(fit(line, Math.max(1, width)), colour);
  if ("problem" in observed)
    return render(
      row(
        `Status unavailable at ${clock(observed.at.toISOString(), now)} · retries every ${pollSeconds}s: ${observed.problem}`,
        "red",
      ),
    );
  const pass = observed.budget.coverage.observation;
  const header = [
    span("SCRIPTORIUM live factory  ", "bold", "cyan"),
    pass.at
      ? span(
          `observed ${clock(pass.at, now)} · ${since(pass.at, now)} old · every ${duration(pollSeconds * 1000)}`,
          now.getTime() - Date.parse(pass.at) > pollSeconds * 2000
            ? "yellow"
            : "dim",
        )
      : span(`status ${unavailable(pass.problem ?? "no observation")}`, "red"),
  ];
  const sections = [
    running(observed, now),
    providers(observed.budget, now),
    queue(observed, now),
    activity(observed, now),
    problems(observed, now),
  ];
  let available = Math.max(0, height - 1 - sections.length);
  const output = [header];
  const fitted = sections.map(({ title, count, note, rows }) => {
    const keep = Math.min(available, rows.length);
    available -= keep;
    const hidden = rows.length - keep;
    const line = [span(title, "bold"), span(`  ${count}`, "cyan", "bold")];
    if (hidden)
      line.push(
        span(` (+${hidden} more row${hidden === 1 ? "" : "s"})`, "dim"),
      );
    if (note) line.push(span(`  ${note}`, "dim"));
    const room = width - lineCells(line) - 1;
    if (room > 0) line.push(span(` ${"─".repeat(room)}`, "dim"));
    return [line, ...rows.slice(0, keep)];
  });
  for (const index of [0, 2, 1, 3, 4])
    for (const line of fitted[index]!) output.push(line);
  if (available > 0)
    output.push([
      span(
        `read-only · rendered ${now.toISOString().slice(11, 19)}Z · Ctrl-C quits`,
        "dim",
      ),
    ]);
  if (output.length > height) {
    const keep = Math.max(0, height - 1);
    output.splice(
      keep,
      Infinity,
      row(`… ${output.length - keep} more lines`, "dim"),
    );
  }
  return output.map(render).join("\n");
}
