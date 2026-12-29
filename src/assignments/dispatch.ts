// Reserves worker slots for eligible work and starts a detached runner for
// each reservation. Reserving and marking the run happen in one transaction,
// so concurrent callers never start the same assignment twice.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readStorageFilesystem } from "../storage-filesystem.ts";
import { eligible, settled } from "./schedule.ts";
import { implementsChange, label, type Store } from "./store.ts";
import { runProcesses } from "./worker.ts";
import { reclaim } from "./workspace.ts";

const minimumFreeBytes = 1024 ** 3;

function lowDisk(home: string, filesystem: typeof readStorageFilesystem) {
  for (const path of [home, join(home, "work"), join(home, "runs")]) {
    try {
      if (
        existsSync(path) &&
        filesystem(path).availableBytes < minimumFreeBytes
      )
        return path;
    } catch {
      // Only a successful observation of low space defers admission.
    }
  }
  return null;
}

export function dispatch(
  store: Store,
  filesystem = readStorageFilesystem,
): void {
  const { workers } = store.settings();
  const reserved = store.change((snapshot, write) => {
    const closed = new Set(
      snapshot.assignments
        .filter(
          (entry) => entry.root === null && entry.closed && settled(entry),
        )
        .map(({ id }) => id),
    );
    for (const entry of snapshot.assignments) {
      if (
        !closed.has(entry.root ?? entry.id) ||
        !implementsChange(entry.operation) ||
        !settled(entry)
      )
        continue;
      try {
        reclaim(store.workspace(entry.id), entry.target, () =>
          entry.runs.some(({ token }) => runProcesses(token).length > 0),
        );
      } catch {
        // A later dispatch can try again. Workspace cleanup is best effort.
      }
    }
    const running = snapshot.assignments.filter(
      ({ state }) => state === "running",
    ).length;
    const low = workers > running ? lowDisk(store.home, filesystem) : null;
    if (low) {
      for (const assignment of eligible(snapshot)) {
        const detail = `Less than 1 GiB is available on the filesystem for ${low}. Free space there, then run scriptorium resume ${label(assignment.id)}.`;
        if (
          assignment.stop?.reason === "low_disk" &&
          assignment.stop.detail === detail
        )
          continue;
        assignment.stop = { reason: "low_disk", detail };
        write.save(assignment);
      }
      return [];
    }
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
  const { SCRIPTORIUM_SESSION: _, ...environment } = process.env;
  const [command, ...args] = [
    ...ownScope(store.settings().slice),
    process.execPath,
    "--disable-warning=ExperimentalWarning",
    fileURLToPath(new URL("runner.ts", import.meta.url)),
    store.home,
    String(id),
    token,
  ];
  spawn(command, args, {
    cwd: store.home,
    detached: true,
    stdio: "ignore",
    env: { ...environment, SCRIPTORIUM_RUN: token },
  }).unref();
}

// A detached process stays in the systemd scope of whatever started it, and
// ends when a harness stops that scope with its conversation. Where a user
// manager is available, each runner gets a scope of its own.
function ownScope(slice?: string): string[] {
  const scope = [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    ...(slice ? [`--slice=${slice}`] : []),
    "--",
  ];
  const probe = spawnSync(scope[0], [...scope.slice(1), "true"], {
    stdio: "ignore",
    timeout: 5000,
  });
  return probe.status === 0 ? scope : [];
}
