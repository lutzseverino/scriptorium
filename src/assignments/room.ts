// The sealed room for work nobody watches: the system's programs, one copy of
// the repository and nothing else of the host. It has no network and holds no
// sign-in. Claude Code runs inside it with everything it starts, and reaches
// its model only through a relay out here, which adds the sign-in.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, request as http } from "node:http";
import { request as https } from "node:https";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const programs = ["/usr", "/opt"];
const home = "/home/worker";

export function room(paths: { read: string[]; write: string[] }): string[] {
  const path = (process.env.PATH ?? "")
    .split(":")
    .filter((entry) =>
      [...programs, "/bin"].some((root) => `${entry}/`.startsWith(`${root}/`)),
    );
  return [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    ...programs.flatMap((root) => ["--ro-bind-try", root, root]),
    ...["bin", "sbin", "lib", "lib64"].flatMap((name) => [
      "--symlink",
      `usr/${name}`,
      `/${name}`,
    ]),
    ...[
      "passwd",
      "group",
      "hosts",
      "ld.so.cache",
      "alternatives",
      "ssl/openssl.cnf",
      "ssl/certs/ca-certificates.crt",
    ].flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    home,
    "--setenv",
    "HOME",
    home,
    "--setenv",
    "PATH",
    [...path, "/usr/bin", "/bin"].join(":"),
    ...paths.read.flatMap((path) => ["--ro-bind", path, path]),
    ...paths.write.flatMap((path) => ["--bind", path, path]),
  ];
}

// What bubblewrap itself is started with. Its environment stays readable
// inside, as that of process 1.
export const roomEnvironment = (token?: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  ...(token ? { SCRIPTORIUM_RUN: token } : {}),
});

const port = "8377";
// The room's own loopback leads to the relay's socket.
const entrance = `const { createServer, connect } = require("node:net");
createServer((inside) => {
  const relay = connect("/model.sock");
  inside.on("error", () => relay.destroy());
  relay.on("error", () => inside.destroy());
  inside.pipe(relay).pipe(inside);
}).listen(${port}, "127.0.0.1", () =>
  require("node:child_process")
    .spawn("/claude", process.argv.slice(1), { stdio: "inherit" })
    .on("exit", (code) => process.exit(code ?? 1)));`;

// The arguments that run Claude Code in a room. `sessions` keeps what a later
// run resumes.
export function claudeRoom(
  paths: Parameters<typeof room>[0],
  sessions: string | null,
  socket: string,
  environment: Record<string, string>,
  args: string[],
): string[] {
  const { stdout } = spawnSync("sh", ["-c", "command -v claude"], {
    encoding: "utf8",
  });
  const variables = {
    ...environment,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    // The relay replaces it.
    CLAUDE_CODE_OAUTH_TOKEN: "none",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  return [
    ...room(paths),
    ...(sessions ? ["--bind", sessions, home] : []),
    "--ro-bind",
    realpathSync(stdout.trim()),
    "/claude",
    "--ro-bind",
    socket,
    "/model.sock",
    ...Object.entries(variables).flatMap((entry) => ["--setenv", ...entry]),
    "--",
    "node",
    "-e",
    entrance,
    "--",
    ...args,
  ];
}

// Read for each request, because a sign-in kept by Claude Code is renewed.
function signIn(): string {
  const { CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CONFIG_DIR } = process.env;
  if (CLAUDE_CODE_OAUTH_TOKEN) return CLAUDE_CODE_OAUTH_TOKEN;
  const directory = CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return JSON.parse(readFileSync(join(directory, ".credentials.json"), "utf8"))
    .claudeAiOauth.accessToken;
}

// Passes on questions to the model and nothing else the account can do.
export async function openRelay() {
  const model = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
  const request = model.startsWith("http:") ? http : https;
  const directory = mkdtempSync(join(tmpdir(), "scriptorium-"));
  const socket = join(directory, "model.sock");
  const server = createServer((asked, answer) => {
    const { method, headers, url = "" } = asked;
    if (
      method !== "POST" ||
      !/^\/v1\/messages(\/count_tokens)?(\?|$)/.test(url)
    )
      return answer.writeHead(404).end();
    let authorization;
    try {
      authorization = `Bearer ${signIn()}`;
    } catch {
      return answer.writeHead(401).end();
    }
    const { host: _, ...passed } = headers;
    const forwarded = request(
      `${model}${url}`,
      { method, headers: { ...passed, authorization } },
      (reply) => {
        answer.writeHead(reply.statusCode!, reply.headers);
        reply.pipe(answer);
        reply.on("error", () => answer.destroy());
      },
    );
    forwarded.on("error", () => answer.destroy());
    answer.on("close", () => forwarded.destroy());
    asked.pipe(forwarded);
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return {
    socket,
    close() {
      server.close();
      server.closeAllConnections();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
