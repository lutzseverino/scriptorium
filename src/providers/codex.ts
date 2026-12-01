// Codex: its credential is the host's copy of a Codex login (`auth.json`),
// which the host keeps renewing.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { codex } from "@ai-hero/sandcastle";
import type {
  LaunchRequest,
  ProviderAdapter,
  ProviderPorts,
} from "../providers.ts";
import { launchAgent } from "./launch.ts";
import { limitError } from "./limit.ts";
import { fullest, UsageReadError, type UsageWindow } from "./usage.ts";

type Effort = "low" | "medium" | "high" | "xhigh";
const efforts: Effort[] = ["low", "medium", "high", "xhigh"];

// Codex signs in from its default home's login.
export const sandboxLogin = "/home/agent/.codex/auth.json";

export function codexAdapter(
  credential: string,
  ports: ProviderPorts,
): ProviderAdapter {
  return {
    name: "codex",
    credential,
    efforts,
    vendorPrefixes: ["gpt-"],
    renderInvocation: (skill, args) => `$${skill}${args ? ` ${args}` : ""}`,
    // The login is mounted read-only as it stands at this launch; the rest of
    // the Codex home stays writable and private to the sandbox.
    async launch(request: LaunchRequest) {
      for (const secret of await loginSecrets(credential))
        request.delivered?.(secret);
      return launchAgent(
        ports.sandcastle,
        request,
        codex(request.model, { effort: request.effort as Effort }),
        [{ hostPath: credential, sandboxPath: sandboxLogin, readonly: true }],
        (event) => {
          if (event.type !== "raw") return;
          let parsed;
          try {
            parsed = JSON.parse(event.line);
          } catch {
            return;
          }
          const message =
            parsed?.type === "error"
              ? parsed.message
              : parsed?.type === "turn.failed"
                ? parsed.error?.message
                : undefined;
          // Keep only provider errors, synchronously and in arrival order,
          // each on its own line: Sandcastle leaves an agent message's last
          // line open. The existing run-log follower redacts them before
          // publication.
          if (typeof message === "string")
            appendFileSync(
              request.log,
              `${endsMidLine(request.log) ? "\n" : ""}${message}\n`,
            );
        },
      );
    },
    readUsage: () => readCodexUsage(credential, ports.codexExecutable),
    loginExpiry: () => codexLoginExpiry(credential),
    usageLimit: (log) => limitError(log, codexLimitErrors),
  };
}

// Whether the file's last byte is not a newline.
function endsMidLine(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

// The `exp` claim, in Unix seconds, of the login's access token, a JWT.
async function codexLoginExpiry(path: string): Promise<Date | null> {
  try {
    const login = JSON.parse(await readFile(path, "utf8"));
    const payload = login?.tokens?.access_token?.split(".")[1];
    const expiry = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    )?.exp;
    const date = new Date(typeof expiry === "number" ? expiry * 1000 : NaN);
    return Number.isFinite(date.getTime()) ? date : null;
  } catch {
    return null;
  }
}

// Codex's usage-limit error, which Sandcastle's failure detail may carry
// behind a prefix or inside its JSON event, such as `You've hit your usage
// limit. … try again at 3:45 PM.`; a relative reset keeps its `in`.
const codexLimitErrors = [
  /You['’]ve hit your usage limit\b(?:.*?\btry again (?:at )?(?!later\b)(?<reset>[^."]+))?/i,
];

// A Codex login's secret values: its API key and its sign-in tokens. A login
// that is not JSON can't sign in, so its launch fails before Sandcastle.
async function loginSecrets(path: string): Promise<string[]> {
  let login;
  try {
    login = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    // A parse error quotes the login, so its message stays out.
    throw new Error(`the Codex login ${path} is not readable JSON`, {
      cause: error,
    });
  }
  const tokens = login?.tokens;
  return [
    login?.OPENAI_API_KEY,
    ...(typeof tokens === "object" && tokens !== null
      ? Object.values(tokens)
      : []),
  ].filter((secret): secret is string => typeof secret === "string");
}

// The Codex app-server's documented rate-limit read, over stdio JSONL. Each
// read signs in from its own private copy of the login, removed afterwards.
export async function readCodexUsage(
  login: string,
  executable: string,
  timeoutMs = 30_000,
): Promise<UsageWindow | null> {
  const home = await mkdtemp(join(tmpdir(), "factory-codex-"));
  try {
    await writeFile(join(home, "auth.json"), await readFile(login), {
      mode: 0o600,
    });
    return await readRateLimits(
      executable,
      { ...process.env, CODEX_HOME: home },
      timeoutMs,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function readRateLimits(
  executable: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<UsageWindow | null> {
  const server = spawn(executable, ["app-server"], {
    stdio: ["pipe", "pipe", "ignore"],
    env,
  });
  const exited = new Promise((resolve) => server.on("close", resolve));
  let cliVersion: string | undefined;
  const readError = (message: string, status?: number) =>
    new UsageReadError(message, { status, cliVersion });
  // One reader for the whole session: each reply settles its request by id.
  const pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  const abandon = (error: Error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  server.on("error", () =>
    abandon(readError("codex app-server could not start")),
  );
  server.stdin.on("error", () =>
    abandon(readError("codex app-server input closed before replying")),
  );
  createInterface({ input: server.stdout })
    .on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const request = pending.get(message?.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) {
        const status =
          message.id === 1 ? refusalStatus(message.error.message) : undefined;
        request.reject(readError("codex app-server refused the read", status));
      } else request.resolve(message.result);
    })
    .on("close", () =>
      abandon(readError("codex app-server closed before replying")),
    );
  const send = (message: object) =>
    server.stdin.write(`${JSON.stringify(message)}\n`);
  // The timers end with the read, rather than outlasting it.
  const timers = new AbortController();
  const request = (method: string, id: number, params?: object) => {
    const reply = new Promise((resolve, reject) =>
      pending.set(id, { resolve, reject }),
    );
    send({ method, id, params });
    return Promise.race([
      reply,
      sleep(timeoutMs, undefined, { signal: timers.signal }).then(() => {
        throw readError("timed out");
      }),
    ]);
  };
  try {
    const initialized = await request("initialize", 0, {
      clientInfo: { name: "factory", title: "Factory", version: "1.0.0" },
    });
    cliVersion = initializedVersion(initialized);
    send({ method: "initialized", params: {} });
    return codexUsage(await request("account/rateLimits/read", 1));
  } finally {
    timers.abort();
    server.kill();
    // The server writes into its Codex home until it exits, so the caller
    // removes that home only afterwards.
    if (server.pid !== undefined) await exited;
  }
}

// Recognize the upstream response at the start of the refusal, before any
// response body. Seam (deferred): Codex RPC interpretation; consumers: 1; extract at 3.
function refusalStatus(message: unknown): number | undefined {
  if (typeof message !== "string") return undefined;
  const status =
    /^(?:failed to fetch codex rate limits: )?[A-Z]+ https?:\/\/[^\s]+ failed: ([1-5]\d{2})(?= |;|$)/.exec(
      message,
    )?.[1];
  return status === undefined ? undefined : Number(status);
}

function initializedVersion(result: unknown): string | undefined {
  if (
    typeof result !== "object" ||
    result === null ||
    !("userAgent" in result) ||
    typeof result.userAgent !== "string"
  )
    return undefined;
  return /^[\w.-]+\/(\d+\.\d+\.\d+)(?= |$)/.exec(result.userAgent)?.[1];
}

// The result of the Codex app-server's `account/rateLimits/read`, whose
// windows reset at Unix seconds and give their lengths in minutes.
export function codexUsage(result: any): UsageWindow | null {
  const limits = result?.rateLimits;
  return fullest(
    [limits?.primary, limits?.secondary].map((window) => ({
      used: window?.usedPercent,
      reset: window?.resetsAt,
      minutes: window?.windowDurationMins,
    })),
  );
}
