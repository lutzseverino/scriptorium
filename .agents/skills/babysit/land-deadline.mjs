import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export class LandingStop extends Error {
  constructor(outcome, detail, evidence = undefined) {
    super(detail);
    this.outcome = outcome;
    this.evidence = evidence;
  }
}

export function credentialRefused(error) {
  for (let cause = error; cause; cause = cause.cause) {
    if (["forbidden", "unauthenticated"].includes(cause.reason)) return true;
  }
  return false;
}

class CommandError extends Error {
  constructor(executable, code, stderr, stdout) {
    super(`${executable} exited ${code}${stderr ? `: ${stderr.trim()}` : ""}`);
    this.code = code;
    this.stdout = stdout;
  }
}

// Use a process group so a timed-out shell or Git command cannot leave its
// validation, hook or transport running. Always await the group's leader.
function command(
  executable,
  args,
  { cwd, signal, maxOutput = 64 * 1024 * 1024 },
) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let stdout = "";
    let stderr = "";
    let failure;
    const kill = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") failure ??= error;
      }
    };
    const collect = (chunk, stream) => {
      if (stream === "stdout") stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > maxOutput) {
        failure = new Error(`${executable} exceeded its output bound.`);
        kill();
      }
    };
    child.stdout
      .setEncoding("utf8")
      .on("data", (chunk) => collect(chunk, "stdout"));
    child.stderr
      .setEncoding("utf8")
      .on("data", (chunk) => collect(chunk, "stderr"));
    child.on("error", (error) => {
      failure ??= error;
    });
    signal.addEventListener("abort", kill, { once: true });
    child.on("close", (code, endedBy) => {
      signal.removeEventListener("abort", kill);
      // The command can exit while one of its descendants is still alive.
      kill();
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0)
        reject(new CommandError(executable, code ?? endedBy, stderr, stdout));
      else resolve(stdout);
    });
  });
}

export class LandingAttempt {
  #controller = new AbortController();
  #timer;
  #end;
  #last = "startup";
  #write;
  #credentialInterrupted = false;
  #stop = () => this.#controller.abort(new Error("Landing was cancelled."));

  constructor(seconds) {
    this.#end = performance.now() + seconds * 1000;
    this.#timer = setTimeout(
      () => this.#controller.abort(new Error("Delivery deadline expired.")),
      Math.max(1, Math.ceil(this.#end - performance.now())),
    );
    process.on("SIGINT", this.#stop);
    process.on("SIGTERM", this.#stop);
  }

  get signal() {
    if (performance.now() >= this.#end)
      this.#controller.abort(new Error("Delivery deadline expired."));
    return this.#controller.signal;
  }

  close() {
    clearTimeout(this.#timer);
    process.off("SIGINT", this.#stop);
    process.off("SIGTERM", this.#stop);
  }

  completed(step) {
    this.signal.throwIfAborted();
    this.#last = step;
    this.#write = undefined;
  }

  async write(step, operation) {
    this.signal.throwIfAborted();
    this.#write = step;
    try {
      return await operation();
    } catch (error) {
      // A settled client refusal is certain. Connectivity and response
      // failures can occur after the platform applied the write.
      if (
        !this.signal.aborted &&
        (credentialRefused(error) ||
          (error.status >= 400 && error.status < 500) ||
          error instanceof LandingStop)
      )
        this.#write = undefined;
      throw error;
    }
  }

  run(executable, args, cwd, maxOutput = undefined) {
    return command(executable, args, { cwd, signal: this.signal, maxOutput });
  }

  async credential(cwd) {
    try {
      return (
        await this.run("gh", ["auth", "token", "--hostname", "github.com"], cwd)
      ).trim();
    } catch (error) {
      // Postern replaces supplier errors with an authentication error. Keep
      // the attempt's deadline outcome when it interrupted the credential read.
      this.#credentialInterrupted = error === this.signal.reason;
      throw error;
    }
  }

  cleanup(executable, args, cwd) {
    // Cleanup runs even when the delivery deadline has already expired.
    return command(executable, args, {
      cwd,
      signal: AbortSignal.timeout(5000),
    });
  }

  async pause() {
    const remaining = this.#end - performance.now();
    await sleep(Math.max(0, Math.min(3000, remaining)), undefined, {
      signal: this.signal,
    });
    this.signal.throwIfAborted();
  }

  fetch(transport) {
    return (input, options) => {
      this.signal.throwIfAborted();
      return transport(input, {
        ...options,
        signal: AbortSignal.any([this.signal, options.signal].filter(Boolean)),
      });
    };
  }

  outcome(error) {
    if (!this.#credentialInterrupted && credentialRefused(error))
      return new LandingStop(
        "owner",
        `Credential refused: ${error.message.replace(/\.$/, "")}. Ask the owner how to proceed.`,
      );
    const status =
      `Last completed: ${this.#last}.` +
      (this.#write
        ? ` Uncertain write: ${this.#write}. Verify it before retrying.`
        : "");
    if (this.signal.aborted)
      return new LandingStop(
        "timeout",
        `${this.signal.reason.message} ${status}`,
      );
    if (error instanceof LandingStop && !this.#write) return error;
    return new LandingStop(
      error.outcome ?? "error",
      this.#write ? `${error.message} ${status}` : error.message,
      error.evidence,
    );
  }
}
