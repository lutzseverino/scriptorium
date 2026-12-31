// The durable record of accepted assignments. Each change is one immediate
// SQLite transaction, so concurrent `scriptorium` processes and detached runners never
// claim, answer or finish the same work twice.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { remove } from "./workspace.ts";

export type Priority = "high" | "normal" | "low";
export type Operation =
  "run" | "implement" | "implement_and_review" | "review" | "outcome";

export const implementsChange = (operation: Operation) =>
  operation === "implement" || operation === "implement_and_review";

export type Review = {
  base: string;
  head: string;
  summary: string;
  findings: { requirement: string; reproduce: string; expected: string }[];
};
// For somebody who wonders later. A null review is one that found nothing.
export type ChangeRecord = {
  summary: string;
  evidence: string;
  risk: string;
  review: string | null;
  issue: string | null;
};
export type State =
  | "accepted"
  | "running"
  | "needs_input"
  | "stopped"
  | "completed"
  | "cancelled";

export type Submission = {
  version: 1;
  key: string;
  operation: Operation;
  title: string;
  brief: string;
  branch?: string;
  base?: string;
  head?: string;
  intent?: string;
  root?: string;
  dependsOn?: string[];
  references?: string[];
  priority?: Priority;
  group?: string;
  check?: string;
  deliver?: string;
  model?: string;
};

export type Run = {
  number: number;
  // Identifies the one runner allowed to finish this run. Recovery replaces it.
  token: string;
  startedAt: string;
  endedAt: string | null;
  // What a continued worker is told; null starts from the brief.
  instruction: string | null;
  outcome: string | null;
  revision: string | null;
  handled?: boolean;
  // How often its lost process was replaced without anybody asking.
  recoveries?: number;
  review?: Review;
};

export type Question = {
  id: string;
  run: number | null;
  // Who can answer: the accountable conversation, or only the owner.
  recipient: "orchestrator" | "owner";
  kind: "worker" | "outcome";
  text: string;
  options: string[];
  recommendation: string | null;
  answer: string | null;
};

export type Reply = {
  id: string;
  closing: boolean;
  text: string;
  notes: string[];
  session: number;
  recordedAt: string;
  deliveredAt: string | null;
};

export type Assignment = {
  id: number;
  // The submission as accepted, for reuse of its key.
  submission: string;
  // The absolute repository path, or empty without one.
  target: string;
  key: string;
  operation: Operation;
  title: string;
  brief: string;
  branch: string | null;
  // The branch of `origin` its finished commit is pushed to, instead of `branch`.
  deliver?: string;
  // Its checked and reviewed head still has to reach that branch.
  pushPending?: boolean;
  // What its commit and pull request will say.
  record?: ChangeRecord & { title: string };
  // The GitHub issue it came from. Nobody watches this work, so it runs in a
  // sealed room.
  issue?: string;
  // The last question or stop its issue was told about, and the comment.
  asked?: { key: string; comment: number };
  // The writer changed it after the review because the requester said so.
  corrected?: boolean;
  // The pull request for one commit.
  pull?: { commit: string; since: string; url: string; note?: string };
  // The worker's model. One starting with `claude` runs in Claude Code, any
  // other in Codex.
  model?: string;
  // It carries on by itself after this time.
  pause?: { reason: string; detail: string; until: string } | null;
  // What it still owes that its conversation was already woken for.
  woken?: string[];
  // A revision, or an assignment whose result this builds on.
  base: string | null;
  check: string | null;
  references: string[];
  root: number | null;
  dependsOn: number[];
  priority: Priority;
  group: string | null;
  createdAt: string;
  urgentSince: string | null;
  hold: string | null;
  state: State;
  stop: { reason: string; detail: string } | null;
  // A wait on the root already returned this result to its conversation.
  reported?: boolean;
  // Its last run continues, keeping what it finished, instead of a new one.
  recovering?: boolean;
  // Given to the next run.
  instruction: string | null;
  workerSession: string | null;
  runs: Run[];
  failedAttempts: number;
  baseRevision: string | null;
  head: string | null;
  checks: "passed" | "failed" | null;
  intent?: string;
  reviewPending?: boolean;
  review?: Review | null;
  result: string | null;
  questions: Question[];
  // Roots only: the accountable conversation and what it owes the requester.
  session: { number: number; address: string } | null;
  notes: { id: string; text: string; delivered: boolean }[];
  replies: Reply[];
  outside?: { text: string; until: string; file?: string };
  closed: boolean;
};

export type Hold = { group: string; reason: string };
export type Snapshot = { assignments: Assignment[]; holds: Hold[] };

export type Settings = {
  model: string;
  effort: string;
  workers: number;
  idleSeconds?: number;
  // The systemd user slice that runners belong to.
  slice?: string;
  // Repositories whose labelled issues are taken on, each with its check.
  issues?: {
    owner: string;
    model: string;
    repositories: Record<string, string>;
  };
};

export const label = (id: number) => `A${id}`;

export function stateHome(environment: NodeJS.ProcessEnv): string {
  return resolve(
    environment.SCRIPTORIUM_HOME ||
      join(homedir(), ".local", "state", "scriptorium", "assignments"),
  );
}

export type Change<Result> = (
  snapshot: Snapshot,
  write: {
    insert(assignment: Omit<Assignment, "id">): Assignment;
    save(assignment: Assignment): void;
    hold(group: string, reason: string | null): void;
    event(
      assignment: number | null,
      session: string | null,
      event: string,
    ): void;
  },
) => Result;

export type Store = ReturnType<typeof openStore>;

export function openStore(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(join(home, "assignments.sqlite"));
  database.exec(`PRAGMA busy_timeout = 10000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL, key TEXT NOT NULL, document TEXT NOT NULL,
      UNIQUE (target, key)
    );
    CREATE TABLE IF NOT EXISTS holds (name TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      at TEXT NOT NULL, assignment INTEGER, session TEXT, event TEXT NOT NULL
    );`);

  const read = (): Snapshot => ({
    assignments: database
      .prepare("SELECT id, document FROM assignments ORDER BY id")
      .all()
      .map((row) => ({
        ...(JSON.parse(row.document as string) as Assignment),
        id: row.id as number,
      })),
    holds: database
      .prepare("SELECT name, reason FROM holds ORDER BY name")
      .all()
      .map((row) => ({
        group: row.name as string,
        reason: row.reason as string,
      })),
  });

  const save = (assignment: Assignment) => {
    database
      .prepare("UPDATE assignments SET document = ? WHERE id = ?")
      .run(JSON.stringify(assignment), assignment.id);
  };

  return {
    home,
    read,
    // Runs `change` over one consistent snapshot and commits it whole, or
    // leaves everything unchanged when it throws.
    change<Result>(change: Change<Result>): Result {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = change(read(), {
          insert(assignment) {
            const { lastInsertRowid } = database
              .prepare(
                "INSERT INTO assignments (target, key, document) VALUES (?, ?, ?)",
              )
              .run(
                assignment.target,
                assignment.key,
                JSON.stringify(assignment),
              );
            return { ...assignment, id: Number(lastInsertRowid) };
          },
          save,
          hold(group, reason) {
            if (reason === null)
              database.prepare("DELETE FROM holds WHERE name = ?").run(group);
            else
              database
                .prepare("INSERT OR REPLACE INTO holds VALUES (?, ?)")
                .run(group, reason);
          },
          event(assignment, session, event) {
            database
              .prepare("INSERT INTO events VALUES (?, ?, ?, ?)")
              .run(new Date().toISOString(), assignment, session, event);
          },
        });
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    settings(): Settings {
      const defaults = { model: "gpt-6.2-sol", effort: "medium", workers: 2 };
      let text;
      try {
        text = readFileSync(join(home, "config.json"), "utf8");
      } catch {
        return defaults;
      }
      return { ...defaults, ...JSON.parse(text) };
    },
    // Something calls `scriptorium tick` regularly, so interrupted, paused and
    // queued work moves without a command or a running worker.
    beat: () => writeFileSync(join(home, "tick"), ""),
    watched: () =>
      Date.now() -
        (statSync(join(home, "tick"), { throwIfNoEntry: false })?.mtimeMs ??
          0) <
      120_000,
    // Where one run keeps its prompt, output and logs.
    runDirectory: (id: number, run: number) =>
      join(home, "runs", label(id), String(run)),
    workspace: (id: number) => ({
      tree: join(home, "work", label(id), "repository"),
      git: join(home, "work", label(id), "git"),
    }),
    // Removes every copy of the repository. Prompts, results and logs stay.
    clear(id: number): void {
      const runs = join(home, "runs", label(id));
      const copies = [
        join(home, "work", label(id)),
        ...(existsSync(runs) ? readdirSync(runs) : []).flatMap((run) =>
          ["checking", "review-copy", "tmp"].map((name) =>
            join(runs, run, name),
          ),
        ),
      ];
      for (const copy of copies)
        try {
          remove(copy);
        } catch (error) {
          console.error(`${copy} stays: ${(error as Error).message}`);
        }
    },
    close: () => database.close(),
  };
}
