import {
  readHostConfiguration,
  type HostConfiguration,
} from "./host-configuration.ts";
import { observe } from "./status-command.ts";
import { renderFrame, type FrameObservation } from "./watch-frame.ts";

export const watchUsage = "node src/main.ts watch <host configuration>";

export type WatchPorts = {
  now(): Date;
  write(text: string): void;
  error(line: string): void;
  // Resolves after `milliseconds`, or early once `signal` aborts.
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
  interrupt: AbortSignal;
  terminal: {
    isTTY: boolean;
    columns(): number | undefined;
    rows?(): number | undefined;
    // Returns a function that removes the resize listener.
    onResize?(listener: () => void): () => void;
  };
  env: { NO_COLOR?: string; TERM?: string };
};

const enter = "\x1b[?1049h\x1b[?25l";
const leave = "\x1b[?25h\x1b[?1049l";
const home = "\x1b[H";
const clearLine = "\x1b[K";
const clearBelow = "\x1b[J";

export async function watch(
  args: string[],
  ports: WatchPorts,
): Promise<number> {
  if (args.length !== 1 || args[0]!.startsWith("--")) {
    ports.error(`Usage: ${watchUsage}`);
    return 2;
  }
  let configuration: HostConfiguration;
  try {
    configuration = readHostConfiguration(args[0]!, ports.error);
  } catch (error) {
    ports.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const terminal = ports.terminal.isTTY && ports.env.TERM !== "dumb";
  const redraw = terminal && !ports.env.NO_COLOR;
  const interval = configuration.pollSeconds * 1000;
  const resizeFailure = new AbortController();
  const interrupted = AbortSignal.any([ports.interrupt, resizeFailure.signal]);
  let last: FrameObservation | undefined;
  let appended = false;
  const draw = () => {
    if (!last) return;
    const frame = renderFrame(last, {
      now: ports.now(),
      width: terminal ? (ports.terminal.columns() ?? 80) : 80,
      height: terminal ? ports.terminal.rows?.() || undefined : undefined,
      colour: redraw,
      pollSeconds: configuration.pollSeconds,
    });
    if (redraw)
      ports.write(
        `${home}${frame.replaceAll("\n", `${clearLine}\n`)}${clearLine}${clearBelow}`,
      );
    else {
      // A plain terminal frame gets the entire window before the separator.
      ports.write(
        terminal ? `${appended ? "\n\n" : ""}${frame}` : `${frame}\n\n`,
      );
      appended = true;
    }
  };
  let removeResize: (() => void) | undefined;
  try {
    if (redraw) {
      ports.write(enter);
      // Redraw the last observation without reading. A draw failure wakes the
      // refresh loop so it can restore the terminal before passing it on.
      removeResize = ports.terminal.onResize?.(() => {
        if (interrupted.aborted) return;
        try {
          draw();
        } catch (error) {
          resizeFailure.abort(error);
        }
      });
    }
    while (!interrupted.aborted) {
      const now = ports.now();
      try {
        last = await observe(configuration, { now: () => now });
      } catch (error) {
        last = {
          problem: error instanceof Error ? error.message : String(error),
          at: now,
        };
      }
      if (resizeFailure.signal.aborted) break;
      draw();
      await ports.sleep(interval, interrupted);
    }
    resizeFailure.signal.throwIfAborted();
  } finally {
    removeResize?.();
    if (redraw) ports.write(leave);
    // The shell's prompt starts below the last appended frame.
    else if (terminal && appended) ports.write("\n");
  }
  return 0;
}
