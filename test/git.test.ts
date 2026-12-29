import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import {
  prepareRunClone,
  readRecovery,
  unpushedChanges,
  type Git,
} from "../src/clone.ts";
import {
  hostGitEnvironment,
  localGitEnvironment,
  runCloneGit,
  type GitCommand,
} from "../src/git.ts";
import { directory } from "./fakes.ts";

const base = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
};

// Runs Git with `environment`, resolving its output, or its error output
// when it fails: a refused or failing call must still run nothing planted.
function gitWith(environment: NodeJS.ProcessEnv, prefix: string[] = []): Git {
  return (cwd, args) =>
    new Promise((resolve) => {
      const child = execFile(
        "git",
        [...prefix, ...args],
        { cwd, env: environment },
        (error, stdout, stderr) => resolve(error ? stderr : stdout),
      );
      // `credential fill` reads its request; every other call reads nothing,
      // and may exit before its input closes.
      child.stdin?.on("error", () => {});
      child.stdin?.end(
        args[0] === "credential" ? "protocol=https\nhost=example.test\n\n" : "",
      );
    });
}

const hooks = ["post-checkout", "pre-commit", "reference-transaction"];

// A run clone whose sandbox planted hooks, in the default directory and in a
// configured `core.hooksPath`, and command-valued configuration. Each writes
// its name to the marker file when it runs.
async function plantedClone(t: TestContext) {
  const root = directory(t);
  const upstream = join(root, "upstream.git");
  const clone = join(root, "run-clone");
  const marker = join(root, "marker");
  const git = gitWith(base);
  await git(root, ["init", "--quiet", "--bare", "-b", "main", upstream]);
  await git(root, ["clone", "--quiet", upstream, clone]);
  writeFileSync(join(clone, "a.txt"), "a\n");
  await git(clone, ["add", "a.txt"]);
  await git(clone, ["commit", "--quiet", "-m", "base"]);
  await git(clone, ["push", "--quiet", "origin", "main"]);
  await git(clone, ["remote", "set-head", "origin", "--auto"]);
  await git(clone, ["switch", "--quiet", "-c", "factory/issue-4"]);
  writeFileSync(join(clone, "b.txt"), "b\n");
  await git(clone, ["add", "b.txt"]);
  await git(clone, ["commit", "--quiet", "-m", "work"]);
  const script = (name: string) => `#!/bin/sh\necho ${name} >> "${marker}"\n`;
  const planted = join(clone, ".git", "planted-hooks");
  for (const directory of [join(clone, ".git", "hooks"), planted]) {
    mkdirSync(directory, { recursive: true });
    for (const hook of hooks) {
      writeFileSync(join(directory, hook), script(hook));
      chmodSync(join(directory, hook), 0o755);
    }
  }
  const executable = (name: string, directory = join(clone, ".git")) => {
    const path = join(directory, name);
    writeFileSync(path, script(name));
    chmodSync(path, 0o755);
    return path;
  };
  // A remote helper in the working tree, which Git runs from the clone's root
  // as `git-remote-x/../vcs-helper` for a remote's `vcs` naming it.
  mkdirSync(join(clone, "git-remote-x"));
  executable("vcs-helper", clone);
  // The upstream's objects stand in for an alternate the sandbox added.
  mkdirSync(join(clone, ".git", "objects", "info"), { recursive: true });
  writeFileSync(
    join(clone, ".git", "objects", "info", "alternates"),
    `${join(upstream, "objects")}\n`,
  );
  // Old unreachable loose objects in `objects/17`, enough for a `gc.auto` of
  // 1 to start the `gc` that a fetch's automatic maintenance runs.
  const loose = join(clone, ".git", "objects", "17");
  mkdirSync(loose, { recursive: true });
  for (let n = 0, found = 0; found < 2; n++) {
    const content = `loose ${n}\n`;
    const object = Buffer.from(`blob ${content.length}\0${content}`);
    const id = createHash("sha1").update(object).digest("hex");
    if (!id.startsWith("17")) continue;
    writeFileSync(join(loose, id.slice(2)), deflateSync(object));
    utimesSync(join(loose, id.slice(2)), 0, 0);
    found++;
  }
  const command = (name: string) => `echo ${name} >> "${marker}"; false`;
  for (const [key, value] of [
    ["core.hooksPath", planted],
    ["core.fsmonitor", command("core.fsmonitor")],
    ["core.sshCommand", command("core.sshCommand")],
    ["core.askPass", executable("core.askPass")],
    ["credential.helper", `!${command("credential.helper")}`],
    ["core.alternateRefsCommand", command("core.alternateRefsCommand")],
    // Git 2.56's default maintenance strategy leaves `gc` out unless enabled.
    ["maintenance.gc.enabled", "true"],
    ["gc.auto", "1"],
    ["gc.autoDetach", "false"],
    ["gc.recentObjectsHook", command("gc.recentObjectsHook")],
    // A local remote whose upload-pack command runs on the host.
    ["protocol.file.allow", "always"],
    ["remote.planted.url", upstream],
    ["remote.planted.uploadpack", command("uploadpack")],
    ["protocol.ext.allow", "always"],
    ["remote.extended.url", `ext::${executable("ext")}`],
    // HTTPS remotes that a helper's `vcs` or a URL rewrite turn into a
    // command, with a protocol policy allowing it.
    ["protocol.x/../vcs-helper.allow", "always"],
    ["remote.helped.url", "https://helped.invalid/repository.git"],
    ["remote.helped.vcs", "x/../vcs-helper"],
    [
      `url.ext::${executable("url-helper")}.insteadOf`,
      "https://rewritten.invalid/",
    ],
    ["remote.rewritten.url", "https://rewritten.invalid/"],
  ])
    await git(clone, ["config", key, value]);
  writeFileSync(join(clone, "c.txt"), "c\n");
  return { clone, upstream, marker, root };
}

// What the host runs in a run clone: its recovery reads and delivery checks,
// Sandcastle's own host calls around a head-strategy run, and calls that
// reach each planted hook, command-valued setting and remote.
async function hostCalls(git: Git, upstreamGit: Git, clone: string) {
  const recovery = await readRecovery(git, clone, "factory/issue-4");
  // The fixture's local upstream stands in for GitHub's HTTPS remote.
  await upstreamGit(clone, ["fetch", "--quiet", "--prune", "origin"]);
  await upstreamGit(clone, ["remote", "set-head", "origin", "--auto"]);
  const unpushed = await unpushedChanges(
    upstreamGit,
    clone,
    "factory/issue-4",
    ["b.txt"],
  );
  await git(clone, ["rev-parse", "--abbrev-ref", "HEAD"]);
  await git(clone, ["config", "user.name"]);
  const head = (await git(clone, ["rev-parse", "HEAD"])).trim();
  await git(clone, ["rev-list", `${head}~1..HEAD`, "--count"]);
  await git(clone, ["status", "--porcelain"]);
  await git(clone, ["add", "c.txt"]);
  await git(clone, ["commit", "--quiet", "-m", "more"]);
  await git(clone, ["update-ref", "refs/heads/probe", "HEAD"]);
  await git(clone, ["switch", "--quiet", "main"]);
  await git(clone, ["fetch", "--quiet", "planted"]);
  await git(clone, ["ls-remote", "extended"]);
  await git(clone, ["ls-remote", "ssh://planted.invalid/repository.git"]);
  await git(clone, ["fetch", "--quiet", "helped"]);
  await git(clone, ["ls-remote", "rewritten"]);
  await git(clone, ["credential", "fill"]);
  return {
    recovery,
    unpushed,
    committed: (await git(clone, ["log", "-1", "--format=%s", "probe"])).trim(),
  };
}

async function supportedGitConfig(
  git: (cwd: string, args: string[]) => Promise<string>,
  cwd: string,
) {
  return new Set((await git(cwd, ["help", "--config"])).trim().split("\n"));
}

const planted = [
  ...hooks,
  "core.fsmonitor",
  "core.sshCommand",
  "core.askPass",
  "credential.helper",
  "core.alternateRefsCommand",
  "gc.recentObjectsHook",
  "uploadpack",
  "ext",
  "vcs-helper",
  "url-helper",
];

function ran(marker: string): Set<string> {
  return new Set(
    existsSync(marker)
      ? readFileSync(marker, "utf8").split("\n").filter(Boolean)
      : [],
  );
}

test("the fixture's planted hooks and command-valued configuration run in Git without the host's settings", async (t) => {
  const { clone, marker } = await plantedClone(t);
  const git = gitWith(base);
  await hostCalls(git, git, clone);
  const observed = ran(marker);
  const supported = await supportedGitConfig(git, clone);
  for (const name of planted) {
    if (name === "gc.recentObjectsHook" && !supported.has(name)) continue;
    assert.ok(observed.has(name), name);
  }
});

test("a run clone's planted hooks and command-valued configuration never run in host Git", async (t) => {
  const { clone, marker } = await plantedClone(t);
  const environment = hostGitEnvironment(base);
  const calls = await hostCalls(
    gitWith(environment),
    gitWith(localGitEnvironment(environment)),
    clone,
  );
  // The calls themselves succeed; only what the sandbox planted is ignored.
  assert.equal(calls.recovery?.branch, "factory/issue-4");
  assert.deepEqual(calls.unpushed, ["b.txt"]);
  assert.equal(calls.committed, "more");
  const observed = ran(marker);
  for (const name of planted) assert.ok(!observed.has(name), name);
});

test("host Git reaches a run clone's remotes over HTTPS alone, whatever the command line allows", async (t) => {
  const { clone, upstream, marker } = await plantedClone(t);
  const git = gitWith(hostGitEnvironment(base), [
    "-c",
    "protocol.allow=always",
  ]);
  for (const remote of [
    upstream,
    "ssh://planted.invalid/repository.git",
    "git://planted.invalid/repository.git",
    "ext::true",
    "helped",
    "rewritten",
  ])
    assert.match(
      await git(clone, ["ls-remote", remote]),
      /transport '[^']+' not allowed/,
      remote,
    );
  assert.deepEqual(ran(marker), new Set());
});

test("only the run clone's copy of the host's shared clone reads a local repository", async (t) => {
  const root = directory(t);
  const upstream = join(root, "upstream.git");
  const shared = join(root, "shared");
  const git = gitWith(base);
  await git(root, ["init", "--quiet", "--bare", "-b", "main", upstream]);
  await git(root, ["clone", "--quiet", upstream, shared]);
  writeFileSync(join(shared, "a.txt"), "a\n");
  await git(shared, ["add", "a.txt"]);
  await git(shared, ["commit", "--quiet", "-m", "base"]);
  await git(shared, ["push", "--quiet", "origin", "main"]);
  const environment = hostGitEnvironment(base);
  assert.match(
    await gitWith(environment)(root, ["clone", "--quiet", shared, "refused"]),
    /transport 'file' not allowed/,
  );
  assert.ok(!existsSync(join(root, "refused")));
  // The fixture's local upstream stands in for GitHub's HTTPS remote, so the
  // recorded calls run without the host's transport limit.
  const local: string[][] = [];
  await prepareRunClone(
    async (cwd, args, options) => {
      if (options?.local) {
        local.push(args);
        return gitWith(localGitEnvironment(environment))(cwd, args);
      }
      return git(cwd, args);
    },
    shared,
    join(root, "clones", "issue-4"),
    upstream,
    { name: "Fixture", email: "fixture@example.test" },
    "factory/issue-4",
    false,
  );
  assert.deepEqual(
    local.map((args) => args[0]),
    ["clone"],
  );
  assert.ok(existsSync(join(root, "clones", "issue-4", "a.txt")));
});

test("host Git keeps the environment's own command-line configuration and never prompts", async (t) => {
  const environment = hostGitEnvironment({
    ...base,
    GIT_TERMINAL_PROMPT: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "fixture.kept",
    GIT_CONFIG_VALUE_0: "yes",
  });
  assert.equal(environment.GIT_TERMINAL_PROMPT, "0");
  const git = gitWith(environment);
  const root = directory(t);
  assert.equal((await git(root, ["config", "fixture.kept"])).trim(), "yes");
  assert.equal(
    (await git(root, ["config", "core.hooksPath"])).trim(),
    "/dev/null",
  );
  assert.throws(
    () => hostGitEnvironment({ GIT_CONFIG_COUNT: "many" }),
    /GIT_CONFIG_COUNT/,
  );
});

test("every Git the host starts, its own and Sandcastle's, inherits the host's settings", () => {
  const source = resolve(import.meta.dirname, "../src");
  for (const file of readdirSync(source, {
    recursive: true,
    encoding: "utf8",
  }).filter(
    (file) =>
      file.endsWith(".ts") &&
      file !== "main.ts" &&
      file !== "assignments/workspace.ts",
  ))
    assert.doesNotMatch(
      readFileSync(join(source, file), "utf8"),
      /\bexec\w*\(\s*"git"|\bspawn\w*\(\s*"git"/,
      file,
    );
  // The `scriptorium` command's one Git call applies them itself.
  const local = readFileSync(join(source, "assignments/workspace.ts"), "utf8");
  assert.equal(local.match(/"git",/g)?.length, 1);
  assert.match(
    local,
    /spawnSync\("git"[^;]*env: localGitEnvironment\(hostGitEnvironment\(environment\)\)/,
  );
  const main = readFileSync(join(source, "main.ts"), "utf8");
  // Applied before the host starts, with every Git started through `run`.
  const applied = main.indexOf(
    "Object.assign(process.env, hostGitEnvironment(process.env));",
  );
  assert.ok(applied > 0);
  assert.ok(applied < main.indexOf("createHost("));
  // Only a call the host asks to read a local repository allows `file`.
  assert.match(
    main,
    /\.\.\.\(options\?\.local\s*\? localGitEnvironment\(process\.env\)\s*:\s*process\.env\),\s*\.\.\.environment,\s*FACTORY_GITHUB_TOKEN/,
  );
});

const executeFile = promisify(execFile);

// This helper returns dummy credentials only, and only for the loopback
// origin. All proxies and HTTPS endpoints in these tests are loopback.
function fixtureCommand(environment: NodeJS.ProcessEnv): GitCommand {
  return async (cwd, args, overrides, input) => {
    const child = executeFile(
      "git",
      [
        "-c",
        "credential.helper=!f() { echo username=fixture; echo password=dummy; }; f",
        ...args,
      ],
      { cwd, env: { ...environment, ...overrides }, timeout: 5000 },
    );
    child.child.stdin?.on("error", () => {});
    child.child.stdin?.end(input);
    return (await child).stdout;
  };
}

async function listen(t: TestContext, server: ReturnType<typeof httpServer>) {
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    if (
      !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      throw error;
    t.skip("loopback TCP listeners are unavailable");
    return;
  }
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

async function httpClone(t: TestContext) {
  const { root, clone, upstream, marker } = await plantedClone(t);
  const cert = join(root, "certificate.pem");
  const key = join(root, "fixture.key");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const requests: { authorization?: string; cookie?: string }[] = [];
  const server = httpsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    async (req, res) => {
      requests.push(req.headers);
      const url = new URL(req.url!, "https://localhost");
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      const child = executeFile("git", ["http-backend"], {
        encoding: "buffer",
        env: {
          ...base,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname.replace("/owner/repo.git", "/upstream.git"),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers["content-type"],
          CONTENT_LENGTH: req.headers["content-length"],
          HTTP_GIT_PROTOCOL: req.headers["git-protocol"] as string | undefined,
        },
      });
      child.child.stdin?.on("error", () => {});
      child.child.stdin?.end(Buffer.concat(body));
      try {
        const { stdout } = await child;
        const split = stdout.indexOf("\r\n\r\n");
        assert.ok(split >= 0);
        for (const header of stdout
          .subarray(0, split)
          .toString()
          .split("\r\n")) {
          const colon = header.indexOf(":");
          if (colon >= 0)
            res.setHeader(
              header.slice(0, colon),
              header.slice(colon + 1).trim(),
            );
        }
        res.setHeader("Set-Cookie", "server=fixture; Path=/");
        res.end(stdout.subarray(split + 4));
      } catch {
        res.writeHead(500).end();
      }
    },
  );
  const port = await listen(t, server);
  if (port === undefined) return;
  const url = `https://localhost:${port}/owner/repo.git`;
  const env = hostGitEnvironment({
    ...base,
    HOME: join(root, "untrusted-home"),
    XDG_CONFIG_HOME: join(root, "xdg"),
    NETRC: join(root, "netrc"),
    HTTPS_PROXY: "",
    https_proxy: "",
    ALL_PROXY: "",
    all_proxy: "",
    NO_PROXY: "",
    no_proxy: "",
    GIT_CONFIG_COUNT: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_SSL_NO_VERIFY: undefined,
    GIT_SSL_CAINFO: undefined,
    GIT_SSL_CAPATH: undefined,
  });
  const raw = fixtureCommand(env);
  const config = (key: string, value: string) =>
    raw(clone, ["config", key, value]);
  await config("remote.origin.url", url);
  const trust = fixtureCommand({
    ...env,
    HOME: root,
    GIT_CONFIG_GLOBAL: undefined,
  });
  const globalConfig = (key: string, value: string) =>
    trust(root, ["config", "--global", key, value]);
  const conditional = join(root, "conditional.gitconfig");
  await globalConfig(`includeIf.gitdir:${clone}/.git.path`, conditional);
  await trust(root, ["config", "--file", conditional, "http.sslCAInfo", cert]);
  const git: Git = (cwd, args) => runCloneGit(trust, cwd, args);
  return {
    root,
    clone,
    upstream,
    marker,
    cert,
    requests,
    port,
    url,
    env,
    raw,
    trust,
    config,
    git,
  };
}

const listOrigin = ["ls-remote", "--heads", "origin"];

test("run clone refresh and comparison ignore direct, URL and included proxies", async (t) => {
  const fixture = await httpClone(t);
  if (!fixture) return;
  const { root, clone, marker, url, env, trust, config, git } = fixture;
  let connections = 0;
  const proxy = httpServer();
  proxy.on("connect", (_req, socket) => {
    connections++;
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  const proxyPort = await listen(t, proxy);
  if (proxyPort === undefined) return;
  const address = `http://127.0.0.1:${proxyPort}`;
  const origin = new URL(url).origin;
  for (const key of [
    "http.proxy",
    `http.${origin}.proxy`,
    `http.${url}.proxy`,
    "remote.origin.proxy",
    "include.path",
    `includeIf.gitdir:${clone}/.path`,
  ]) {
    const include = join(root, "included.gitconfig");
    if (key.startsWith("include")) {
      writeFileSync(include, `[http "${url}"]\nproxy = ${address}\n`);
      await config(key, include);
    } else await config(key, address);
    const before = connections;
    await assert.rejects(trust(clone, listOrigin), /502/);
    assert.ok(connections > before, key);
    const blocked = connections;
    await git(clone, ["fetch", "--quiet", "--prune", "origin"]);
    await git(clone, ["remote", "set-head", "origin", "--auto"]);
    assert.deepEqual(
      await unpushedChanges(git, clone, "factory/issue-4", ["b.txt"]),
      ["b.txt"],
    );
    assert.equal(connections, blocked, key);
    await trust(clone, ["config", "--unset", key]);
  }
  assert.deepEqual(ran(marker), new Set());

  const before = connections;
  await assert.rejects(
    runCloneGit(
      fixtureCommand({ ...env, https_proxy: address }),
      clone,
      listOrigin,
    ),
    /502/,
  );
  assert.ok(connections > before);
  const conditional = join(root, "host-proxy.gitconfig");
  await trust(root, [
    "config",
    "--file",
    conditional,
    `http.${url}.proxy`,
    address,
  ]);
  const include = `includeIf.gitdir:${clone}/.git.path`;
  await trust(root, ["config", "--global", "--add", include, conditional]);
  const beforeGlobal = connections;
  await assert.rejects(trust(clone, listOrigin), /502/);
  await assert.rejects(
    git(clone, ["fetch", "--quiet", "--prune", "origin"]),
    /502/,
  );
  await assert.rejects(
    git(clone, ["remote", "set-head", "origin", "--auto"]),
    /502/,
  );
  await assert.rejects(
    unpushedChanges(git, clone, "factory/issue-4", ["b.txt"]),
    /502/,
  );
  assert.ok(connections >= beforeGlobal + 4);
});

test("run clone transport retains a host gitdir include with local configuration excluded", async (t) => {
  const { root, clone, upstream } = await plantedClone(t);
  const local = fixtureCommand(
    localGitEnvironment(
      hostGitEnvironment({
        ...base,
        HOME: root,
        XDG_CONFIG_HOME: join(root, "xdg"),
        GIT_CONFIG_GLOBAL: undefined,
      }),
    ),
  );
  const url = "https://fixture.invalid/repository.git";
  const hostInclude = join(root, "host.gitconfig");
  const include = `includeIf.gitdir:${clone}/.git.path`;
  await local(root, ["config", "--global", include, hostInclude]);
  await local(root, [
    "config",
    "--file",
    hostInclude,
    `url.${upstream.slice(0, -4)}.insteadOf`,
    "https://fixture.invalid/repository",
  ]);
  await local(clone, ["config", "remote.origin.url", url]);
  assert.match(await local(clone, listOrigin), /refs\/heads\/main/);
  // This longer, clone-supplied rewrite would win if the transport loaded it.
  await local(clone, [
    "config",
    `url.${join(root, "missing.git")}.insteadOf`,
    url,
  ]);
  await assert.rejects(local(clone, listOrigin), /missing\.git/);
  assert.match(
    await runCloneGit(local, clone, listOrigin),
    /refs\/heads\/main/,
  );
  if (!/^git version 2\.31(?:\.|\s|$)/.test(await local(root, ["version"]))) {
    // An isolated system config exercises the same scope without touching
    // the machine's system config.
    await local(root, ["config", "--global", "--unset", include]);
    const system = join(root, "system.gitconfig");
    await local(root, ["config", "--file", system, include, hostInclude]);
    const systemGit: GitCommand = (cwd, args, overrides, input) =>
      local(
        cwd,
        args,
        {
          GIT_CONFIG_NOSYSTEM: undefined,
          GIT_CONFIG_SYSTEM: system,
          ...overrides,
        },
        input,
      );
    assert.match(
      await runCloneGit(systemGit, clone, listOrigin),
      /refs\/heads\/main/,
    );
  }
});

test("run clone TLS settings cannot trust the loopback server", async (t) => {
  const fixture = await httpClone(t);
  if (!fixture) return;
  const { root, clone, cert, url, raw, config } = fixture;
  const caPath = join(root, "ca");
  mkdirSync(caPath);
  writeFileSync(join(caPath, "fixture.pem"), readFileSync(cert));
  execFileSync("openssl", ["rehash", caPath]);
  for (const [name, value] of [
    ["sslVerify", "false"],
    ["sslCAInfo", cert],
    ["sslCAPath", caPath],
  ]) {
    for (const prefix of ["http", `http.${url}`]) {
      const key = `${prefix}.${name}`;
      await config(key, value);
      assert.match(await raw(clone, listOrigin), /refs\/heads\/main/);
      await assert.rejects(
        runCloneGit(raw, clone, listOrigin),
        /certificate|SSL/i,
      );
      await raw(clone, ["config", "--unset", key]);
    }
  }
});

test("run clone HTTP settings cannot change resolution, send credentials early or use a cookie file", async (t) => {
  const fixture = await httpClone(t);
  if (!fixture) return;
  const { root, clone, port, url, requests, trust, config, git } = fixture;
  const cookie = join(root, "cookies.txt");
  const original = "localhost\tFALSE\t/\tTRUE\t0\tplanted\tfixture\n";
  const supported = await supportedGitConfig(trust, clone);
  if (supported.has("http.curloptResolve")) {
    const resolveKey = `http.${url}.curloptResolve`;
    await config(resolveKey, `localhost:${port}:127.0.0.2`);
    await assert.rejects(trust(clone, listOrigin), /connect/i);
    assert.match(await git(clone, listOrigin), /refs\/heads\/main/);
    await trust(clone, ["config", "--unset", resolveKey]);
  }

  writeFileSync(cookie, original);
  if (supported.has("http.proactiveAuth"))
    await config(`http.${url}.proactiveAuth`, "basic");
  await config(`http.${url}.cookieFile`, cookie);
  await config("http.saveCookies", "true");
  requests.length = 0;
  assert.match(await trust(clone, listOrigin), /refs\/heads\/main/);
  if (supported.has("http.proactiveAuth"))
    assert.ok(
      requests.some(
        (request) =>
          request.authorization ===
          `Basic ${Buffer.from("fixture:dummy").toString("base64")}`,
      ),
    );
  assert.ok(
    requests.some((request) => request.cookie?.includes("planted=fixture")),
  );
  assert.match(readFileSync(cookie, "utf8"), /server\s+fixture/);

  writeFileSync(cookie, original);
  requests.length = 0;
  assert.match(await git(clone, listOrigin), /refs\/heads\/main/);
  assert.ok(requests.length);
  assert.ok(
    requests.every((request) => !request.authorization && !request.cookie),
  );
  assert.equal(readFileSync(cookie, "utf8"), original);
});

test("isolated refresh updates packed refs and recovery compares against the published branch", async (t) => {
  const { root, clone, upstream, marker } = await plantedClone(t);
  const local = fixtureCommand(localGitEnvironment(hostGitEnvironment(base)));
  unlinkSync(join(clone, ".git", "objects", "info", "alternates"));
  const include = join(root, "origin.gitconfig");
  writeFileSync(include, '[remote "origin"]\nuploadpack = false\n');
  await local(clone, ["config", "include.path", include]);
  await assert.rejects(local(clone, listOrigin));
  const git: Git = (cwd, args) => runCloneGit(local, cwd, args);
  const branch = "factory/issue-4";
  const head = await local(clone, ["rev-parse", "HEAD"]);
  await local(clone, ["update-ref", "refs/remotes/origin/stale", head.trim()]);
  await local(clone, ["pack-refs", "--all"]);

  const publisher = join(root, "publisher");
  await local(root, ["clone", "--quiet", upstream, publisher]);
  await local(publisher, ["switch", "--quiet", "-c", "trunk"]);
  writeFileSync(join(publisher, "published.txt"), "published\n");
  await local(publisher, ["add", "published.txt"]);
  await local(publisher, ["commit", "--quiet", "-m", "remote"]);
  await local(publisher, ["tag", "published"]);
  await local(publisher, ["push", "--quiet", "origin", "trunk", "published"]);
  await local(root, [
    "--git-dir",
    upstream,
    "symbolic-ref",
    "HEAD",
    "refs/heads/trunk",
  ]);
  await git(clone, ["fetch", "--quiet", "--prune", "origin"]);
  await git(clone, ["remote", "set-head", "origin", "--auto"]);

  assert.equal(
    (await local(clone, ["symbolic-ref", "refs/remotes/origin/HEAD"])).trim(),
    "refs/remotes/origin/trunk",
  );
  assert.equal(
    await local(clone, ["show", "published:published.txt"]),
    "published\n",
  );
  assert.equal(
    await local(clone, ["for-each-ref", "refs/remotes/origin/stale"]),
    "",
  );

  // Publish a branch tip after refresh. Comparison must fetch this new
  // object by ID, while still reporting the run clone's unpushed change.
  writeFileSync(join(publisher, "other.txt"), "other\n");
  await local(publisher, ["add", "other.txt"]);
  await local(publisher, ["commit", "--quiet", "-m", "later"]);
  const remoteHead = (await local(publisher, ["rev-parse", "HEAD"])).trim();
  await local(publisher, [
    "push",
    "--quiet",
    "origin",
    `HEAD:refs/heads/${branch}`,
  ]);
  await assert.rejects(local(clone, ["cat-file", "-e", remoteHead]));
  assert.deepEqual(await unpushedChanges(git, clone, branch, ["b.txt"]), [
    "b.txt",
  ]);
  assert.equal(
    await local(clone, ["show", `${remoteHead}:other.txt`]),
    "other\n",
  );
  assert.equal((await readRecovery(git, clone, branch))?.head, head.trim());
  assert.equal(readFileSync(join(clone, "c.txt"), "utf8"), "c\n");
  assert.deepEqual(ran(marker), new Set());
});
