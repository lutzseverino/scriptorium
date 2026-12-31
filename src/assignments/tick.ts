// One pass over all work, for a timer to repeat. It continues what lost its
// process or waited for a time, then wakes each conversation that owes
// something and isn't already busy.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dispatch } from "./dispatch.ts";
import { delivered, recover } from "./engine.ts";
import { followIssues } from "./issues.ts";
import { canWake, find, openQuestion, scope } from "./schedule.ts";
import { label, type Assignment, type Store } from "./store.ts";
import { describe } from "./view.ts";

const t3 = (...args: string[]) =>
  execFileSync("t3", ["thread", ...args, "--json"], {
    encoding: "utf8",
    timeout: 12_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

export async function tick(store: Store): Promise<void> {
  store.beat();
  await recover(store);
  // First, so that nothing withdrawn goes out.
  await followIssues(store);
  dispatch(store);
  for (const root of store.read().assignments)
    if (canWake(root.session?.address))
      try {
        wake(store, root);
      } catch (error) {
        // The next pass tries again. One conversation never blocks another.
        console.error(`${label(root.id)}: ${(error as Error).message}`);
      }
}

// What the conversation owes, each named so that it changes when that arises
// again. A host restart cuts turns off, so everything counts as new after one.
function owed(store: Store, root: Assignment): string[] {
  const snapshot = store.read();
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return scope(snapshot, root).flatMap((entry) => {
    // The requester has to answer this one, not the conversation.
    if (openQuestion(entry)?.kind === "outcome") return [];
    const { next, question } = describe(store, snapshot, entry, null);
    if (!next) return [];
    const occurrence = [
      entry.runs.at(-1)?.token,
      question?.id,
      entry.outside?.until,
      root.session!.number,
      boot,
    ];
    return [`${label(entry.id)} ${next.reason} ${occurrence.join(" ")}`];
  });
}

function wake(store: Store, root: Assignment): void {
  const { address } = root.session!;
  const unconfirmed = root.replies.filter((reply) => !reply.deliveredAt);
  const due = owed(store, root);
  const woken = root.woken ?? [];
  const remember = (to: string[]) =>
    store.change((snapshot, write) => {
      const current = find(snapshot, root.id);
      if (
        String(current.woken ?? []) !== String(woken) ||
        current.session!.address !== address
      )
        return false;
      write.save({ ...current, woken: to });
      return true;
    });
  const news = due.some((entry) => !woken.includes(entry));
  if (!news) {
    const still = woken.filter((entry) => due.includes(entry));
    if (still.length < woken.length) remember(still);
    if (!due.length || !unconfirmed.length) return;
  }
  const id = address.slice("t3:".length);
  const { thread, messages } = JSON.parse(t3("show", id, "--messages", "30"));
  // A message would answer an open request there instead of the conversation.
  if (
    thread.activeRunId ||
    ["running", "queued", "starting", "preparing"].includes(thread.status) ||
    thread.pendingRequestCount ||
    thread.archived ||
    thread.snoozed
  )
    return;
  const seen = (text: string) =>
    messages.some(
      (message: { role: string; text: string }) =>
        message.role === "assistant" && message.text.trim() === text.trim(),
    );
  if (unconfirmed.length && unconfirmed.every(({ text }) => seen(text))) {
    delivered(store, address, root.id);
    return;
  }
  if (!news || !remember(due)) return;
  try {
    t3(
      "send",
      id,
      `Scriptorium wake for ${label(root.id)}. Check what is owed and continue within the existing instructions. This is not an owner answer.`,
    );
  } catch (error) {
    // A message that timed out may have arrived, so it isn't sent twice.
    if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT")
      store.change((snapshot, write) =>
        write.save({ ...find(snapshot, root.id), woken }),
      );
    throw error;
  }
}
