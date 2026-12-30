// The durable record of accepted assignments. Each change is one immediate
// SQLite transaction, so concurrent `scriptorium` processes and detached runners never
// claim, answer or finish the same work twice.
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Merge } from "./merges.ts";

export type Priority = "high" | "normal" | "low";
export type Operation =
  "run" | "implement" | "implement_and_review" | "review" | "outcome";

export const implementsChange = (operation: Operation) =>
  operation === "implement" || operation === "implement_and_review";

export type Review = {
  base: string;
  head: string;
  verdict: "approved" | "rejected";
  summary: string;
  findings: { requirement: string; reproduce: string; expected: string }[];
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
  review?: Review;
};

export type Question = {
  id: string;
  run: number | null;
  // Who can answer: the accountable conversation, or only the owner.
  recipient: "orchestrator" | "owner";
  kind: "worker" | "attempt_limit" | "outcome";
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
  attemptLimit: number;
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
  merges?: Merge[];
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
    // Where one run keeps its prompt, output and logs.
    runDirectory: (id: number, run: number) =>
      join(home, "runs", label(id), String(run)),
    workspace: (id: number) => ({
      tree: join(home, "work", label(id), "repository"),
      git: join(home, "work", label(id), "git"),
    }),
    close: () => database.close(),
  };
}
