// Reserves worker slots for eligible work and starts a detached runner for
// each reservation. Reserving and marking the run happen in one transaction,
// so concurrent callers never start the same assignment twice.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eligible } from "./schedule.ts";
import type { Store } from "./store.ts";

export function dispatch(store: Store): void {
  const { workers } = store.settings();
  const reserved = store.change((snapshot, write) => {
    const running = snapshot.assignments.filter(
      ({ state }) => state === "running",
    ).length;
    return eligible(snapshot)
      .slice(0, Math.max(0, workers - running))
      .map((assignment) => {
        const last = assignment.runs.at(-1);
        if (assignment.recovering && last) {
          assignment.recovering = false;
          assignment.state = "running";
          assignment.stop = null;
          last.token = randomUUID();
          last.startedAt = new Date().toISOString();
          last.endedAt = null;
          last.outcome = null;
          write.save(assignment);
          write.event(assignment.id, null, `run ${last.number} recovered`);
          return { id: assignment.id, token: last.token };
        }
        const run = {
          number: assignment.runs.length + 1,
          token: randomUUID(),
          startedAt: new Date().toISOString(),
          endedAt: null,
          instruction: assignment.instruction,
          outcome: null,
          revision: null,
        };
        assignment.runs.push(run);
        assignment.reported = false;
        assignment.state = "running";
        assignment.stop = null;
        assignment.instruction = null;
        write.save(assignment);
        write.event(assignment.id, null, `run ${run.number} started`);
        return { id: assignment.id, token: run.token };
      });
  });
  for (const { id, token } of reserved) startRunner(store, id, token);
}

function startRunner(store: Store, id: number, token: string): void {
  // The caller's identity stays out of everything the runner starts.
  const { SC_SESSION: _, ...environment } = process.env;
  spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      fileURLToPath(new URL("runner.ts", import.meta.url)),
      store.home,
      String(id),
      token,
    ],
    {
      cwd: store.home,
      detached: true,
      stdio: "ignore",
      env: { ...environment, SC_RUN: token },
    },
  ).unref();
}
