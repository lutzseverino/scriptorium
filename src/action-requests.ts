// Producer-owned checkpoint for the public action-request journal.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { durableAppend, durableReplace } from "./durable-append.ts";

export type ActionRequest = {
  version: 1;
  key: string;
  recipient: "owner" | "maintainers";
  permalink: string;
  time: string;
};

type Checkpoint = { version: 1; offset: number; pending?: string };

export function createActionRequests(stateDirectory: string) {
  const log = join(stateDirectory, "action-requests.jsonl");
  const path = join(stateDirectory, "action-requests-state.json");
  const save = (state: Checkpoint) =>
    durableReplace(path, `${JSON.stringify(state)}\n`);
  let indexedOffset = -1;
  const keys = new Set<string>();

  function recover(): Checkpoint {
    const state: Checkpoint = existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : { version: 1, offset: 0 };
    if (
      state.version !== 1 ||
      !Number.isSafeInteger(state.offset) ||
      state.offset < 0
    )
      throw new Error("Invalid action-request journal checkpoint");
    if (state.pending !== undefined) {
      const pending = state.pending;
      durableAppend(log, state.offset, pending);
      state.offset += Buffer.byteLength(pending);
      delete state.pending;
      save(state);
    }
    const size = existsSync(log) ? statSync(log).size : 0;
    if (size !== state.offset)
      throw new Error(
        "The action-request journal length disagrees with its checkpoint",
      );
    if (indexedOffset !== size) {
      keys.clear();
      if (size)
        for (const line of readFileSync(log, "utf8").trimEnd().split("\n"))
          keys.add(JSON.parse(line).key);
      indexedOffset = size;
    }
    return state;
  }

  return {
    recover() {
      recover();
    },
    append({ key, recipient, permalink, time }: ActionRequest) {
      const state = recover();
      if (keys.has(key)) return;
      const pending = `${JSON.stringify({ version: 1, key, recipient, permalink, time })}\n`;
      save({ ...state, pending });
      durableAppend(log, state.offset, pending);
      state.offset += Buffer.byteLength(pending);
      save(state);
      indexedOffset = state.offset;
      keys.add(key);
    },
  };
}
