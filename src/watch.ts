// The live view: a read-only, human-oriented terminal view of the host's
// status observation, redrawn every `pollSeconds` until interrupted. It reads
// what `status` reads, without live usage, and writes only to its output.
import {
  readHostConfiguration,
  type HostConfiguration,
} from "./host-configuration.ts";
import { observe, type Observed } from "./status-command.ts";
import { printable, renderFrame } from "./watch-frame.ts";

export const watchUsage = "node src/main.ts watch <host configuration>";

export type WatchPorts = {
  now(): Date;
  write(text: string): void;
  error(line: string): void;
  // Resolves after `milliseconds`, or early once `signal` aborts.
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
  // Aborts on an interrupt.
  interrupt: AbortSignal;
  terminal: {
    // Whether output is a terminal that can redraw in place.
    isTTY: boolean;
    columns(): number | undefined;
    rows?(): number | undefined;
    // Calls `listener` when the terminal resizes, until the returned
    // function removes it.
    onResize?(listener: () => void): () => void;
  };
  env: { NO_COLOR?: string; TERM?: string };
};

// Screen control, written only to a terminal: the alternate screen with the
// cursor hidden while the view runs, each frame drawn from the top with
// stale text cleared, and the terminal as it was on exit.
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
  // Redrawing in place takes escape sequences, so only a colour terminal
  // redraws. With NO_COLOR a terminal gets plain frames appended, as outside
  // one, but sized to its window: each ends at the cursor, with the blank
  // line that separates it written before the next, so it has every row a
  // redrawn frame has.
  const redraw = terminal && !ports.env.NO_COLOR;
  const interval = configuration.pollSeconds * 1000;
  const width = () =>
    terminal ? Math.max(20, ports.terminal.columns() ?? 80) : 80;
  const rows = () => (terminal ? ports.terminal.rows?.() : undefined);
  let last: { observed: Observed | Error; at: Date } | null = null;
  let appended = false;
  // Each draw renders at the current time, so a resize between reads shows
  // the observation's age and run timings as of the redraw.
  const draw = () => {
    if (!last) return;
    const now = ports.now();
    const lines = (
      last.observed instanceof Error
        ? `The observation could not be read at ${last.at.toISOString()}: ${printable(last.observed.message)}\nThe view retries every ${configuration.pollSeconds}s.`
        : renderFrame(last.observed, {
            now,
            width: width(),
            height: rows(),
            colour: redraw,
            pollSeconds: configuration.pollSeconds,
          })
    ).split("\n");
    // On screen, a frame taller than the window would scroll its top away.
    const height = rows();
    if (height && lines.length > height)
      lines.splice(
        height - 1,
        Infinity,
        `… ${lines.length - height + 1} more lines; enlarge the terminal to see them`,
      );
    if (!redraw) {
      ports.write(
        terminal
          ? `${appended ? "\n\n" : ""}${lines.join("\n")}`
          : `${lines.join("\n")}\n\n`,
      );
      appended = true;
      return;
    }
    ports.write(
      `${home}${lines.join(`${clearLine}\n`)}${clearLine}${clearBelow}`,
    );
  };
  if (redraw) ports.write(enter);
  // A resize redraws the last observation at the new size without reading.
  const removeResize = redraw ? ports.terminal.onResize?.(draw) : undefined;
  try {
    while (!ports.interrupt.aborted) {
      const now = ports.now();
      let observed: Observed | Error;
      try {
        observed = await observe(configuration, { now: () => now });
      } catch (error) {
        observed = error instanceof Error ? error : new Error(String(error));
      }
      last = { observed, at: now };
      draw();
      await ports.sleep(interval, ports.interrupt);
    }
  } finally {
    removeResize?.();
    if (redraw) ports.write(leave);
    // The shell's prompt starts below the last appended frame.
    else if (terminal && appended) ports.write("\n");
  }
  return 0;
}
