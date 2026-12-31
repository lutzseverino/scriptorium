import assert from "node:assert/strict";
import { execFile, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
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
  readRunCloneBranch,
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
      file !== "assignments/workspace.ts" &&
      file !== "assignments/delivery.ts",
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
  // Delivery signs in as the requester, only to fetch and push, and only in
  // the requester's repository, never in a worker's copy.
  const delivery = readFileSync(
    join(source, "assignments/delivery.ts"),
    "utf8",
  );
  assert.equal(delivery.match(/\bspawnSync\(/g)?.length, 1);
  assert.deepEqual(
    [...delivery.matchAll(/ remote\(repository, \[\s*"(\w+)"/g)].map(
      ([, command]) => command,
    ),
    ["fetch", "push"],
  );
  assert.match(delivery, /core\.hooksPath=\/dev\/null/);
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
const branch = "factory/issue-4";
const fetchOrigin = ["fetch", "--quiet", "--prune", "origin"];
const setHead = ["remote", "set-head", "origin", "--auto"];

function commands(environment: NodeJS.ProcessEnv) {
  const helper =
    "credential.helper=!f() { echo username=fixture; echo password=dummy; }; f";
  const execute: GitCommand = async (cwd, args, overrides) => {
    const env = { ...environment, ...overrides };
    const { stdout } = await executeFile("git", ["-c", helper, ...args], {
      cwd,
      env,
      timeout: 5000,
    });
    return stdout;
  };
  const host: Git = (cwd, args) => execute(cwd, args);
  const isolated: Git = (cwd, args) => runCloneGit(execute, cwd, args);
  return { host, isolated };
}

async function listen(t: TestContext, server: ReturnType<typeof httpServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

test("run clone HTTP settings cannot change host Git's transport", async (t) => {
  const { root, clone } = await plantedClone(t);
  const cert = join(root, "certificate.pem");
  execSync(
    "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost " +
      "-addext subjectAltName=DNS:localhost -keyout key -out certificate.pem",
    { cwd: root, stdio: "ignore" },
  );
  execSync("openssl rehash .", { cwd: root });
  const env = hostGitEnvironment({
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const raw = commands(env);
  const { host, isolated } = commands({ ...env, GIT_SSL_CAINFO: cert });
  const main = (await host(clone, ["rev-parse", "main"])).trim();
  const requests: { authorization?: string; cookie?: string }[] = [];
  // Dumb HTTP needs only the already present tip and its default branch.
  const server = httpsServer(
    { key: readFileSync(join(root, "key")), cert: readFileSync(cert) },
    (req, res) => {
      requests.push(req.headers);
      if (req.url?.startsWith("/missing")) return res.writeHead(404).end();
      res.setHeader("Set-Cookie", "server=fixture; Path=/");
      res.end(
        req.url?.endsWith("/HEAD")
          ? "ref: refs/heads/main\n"
          : `${main}\trefs/heads/main\n`,
      );
    },
  );
  const port = await listen(t, server);
  const origin = `https://localhost:${port}`;
  const url = `${origin}/owner/repo.git`;
  const config = (key: string, value: string) =>
    host(clone, ["config", key, value]);
  await config("remote.origin.url", url);
  const list = (git: Git) => git(clone, ["ls-remote", "--heads", "origin"]);
  async function headers(git: Git) {
    requests.length = 0;
    assert.match(await list(git), /refs\/heads\/main/);
    return requests;
  }

  let connections = 0;
  const proxy = httpServer();
  proxy.on("connection", () => connections++);
  proxy.on("connect", (_req, socket) => {
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  const address = `http://127.0.0.1:${await listen(t, proxy)}`;
  const include = join(root, "included.gitconfig");
  const operations = {
    fetch: (git: Git) => git(clone, fetchOrigin),
    "set-head": (git: Git) => git(clone, setHead),
    unpushedChanges: (git: Git) =>
      unpushedChanges(git, clone, branch, ["b.txt"]),
  };
  for (const source of ["local", "include.path"]) {
    const file = source === "local" ? join(clone, ".git", "config") : include;
    if (source === "include.path") await config(source, file);
    for (const key of [
      "http.proxy",
      `http.${origin}.proxy`,
      `http.${url}.proxy`,
      "remote.origin.proxy",
    ]) {
      await host(clone, ["config", "--file", file, key, address]);
      for (const [name, run] of Object.entries(operations))
        await t.test(`${source} ${key} on ${name}`, async () => {
          connections = 0;
          await assert.rejects(run(host), /502/);
          assert.ok(connections);
          connections = 0;
          await run(isolated);
          assert.equal(connections, 0);
        });
      await host(clone, ["config", "--file", file, "--unset", key]);
    }
  }

  await t.test("host environment and global proxies still apply", async () => {
    const proxied = commands({ ...env, https_proxy: address });
    await assert.rejects(list(proxied.isolated), /502/);
    await host(root, ["config", "--global", "http.proxy", address]);
    await assert.rejects(list(isolated), /502/);
    await host(root, ["config", "--global", "--unset", "http.proxy"]);
  });

  async function check(
    key: string,
    value: string,
    verify: () => Promise<void>,
  ) {
    await config(key, value);
    await t.test(key, verify);
    await host(clone, ["config", "--unset", key]);
  }
  for (const [name, value] of Object.entries({
    sslVerify: "false",
    sslCAInfo: cert,
    sslCAPath: root,
  }))
    for (const prefix of ["http", `http.${url}`])
      await check(`${prefix}.${name}`, value, async () => {
        await headers(raw.host);
        await assert.rejects(list(raw.isolated), /certificate|SSL/i);
      });

  const supported = await supportedGitConfig(host, clone);
  if (supported.has("http.curloptResolve")) {
    const address = `localhost:${port}:127.0.0.2`;
    await check(`http.${url}.curloptResolve`, address, async () => {
      await assert.rejects(list(host), /connect/i);
      await headers(isolated);
    });
  }
  if (supported.has("http.proactiveAuth"))
    await check(`http.${url}.proactiveAuth`, "basic", async () => {
      assert.match((await headers(host))[0].authorization ?? "", /^Basic /);
      assert.ok((await headers(isolated)).every((r) => !r.authorization));
    });

  await t.test("cookieFile and saveCookies", async () => {
    const cookie = join(root, "cookies.txt");
    const original = "localhost\tFALSE\t/\tTRUE\t0\tplanted\tfixture\n";
    await config(`http.${url}.cookieFile`, cookie);
    await config("http.saveCookies", "true");
    writeFileSync(cookie, original);
    assert.ok(
      (await headers(host)).some((r) => r.cookie?.includes("planted=fixture")),
    );
    assert.match(readFileSync(cookie, "utf8"), /server\s+fixture/);
    writeFileSync(cookie, original);
    assert.ok((await headers(isolated)).every((r) => !r.cookie));
    assert.equal(readFileSync(cookie, "utf8"), original);
  });

  await t.test("a missing branch commit causes no lazy fetch", async () => {
    const git: Git = (cwd, args, options) =>
      (options?.runClone ? isolated : host)(cwd, args);
    assert.equal(await readRunCloneBranch(git, clone), branch);
    await config("remote.origin.url", `${origin}/missing`);
    await config("remote.origin.promisor", "true");
    const ref = join(clone, ".git", "refs", "heads", branch);
    writeFileSync(ref, `${"f".repeat(40)}\n`);
    let contacts = 0;
    server.on("connection", () => contacts++);
    assert.equal(await readRunCloneBranch(host, clone), null);
    assert.ok(contacts);
    contacts = 0;
    assert.equal(await readRunCloneBranch(git, clone), null);
    assert.equal(contacts, 0);
  });
});

test("isolated refresh updates and prunes packed refs and compares a newly published branch", async (t) => {
  const { clone, upstream, marker } = await plantedClone(t);
  unlinkSync(join(clone, ".git", "objects", "info", "alternates"));
  const env = localGitEnvironment(hostGitEnvironment(base));
  const { host: local, isolated: git } = commands(env);
  const stale = "refs/remotes/origin/stale";
  await local(clone, ["update-ref", stale, "HEAD"]);
  await local(clone, ["pack-refs", "--all"]);
  async function publish(name: string) {
    const commit = ["commit-tree", "main^{tree}", "-p", "main", "-m", name];
    const id = (await local(upstream, commit)).trim();
    await local(upstream, ["update-ref", `refs/heads/${name}`, id]);
    return id;
  }
  const main = await publish("main");
  await local(upstream, ["branch", "trunk", main]);
  await local(upstream, ["symbolic-ref", "HEAD", "refs/heads/trunk"]);
  await git(clone, fetchOrigin);
  await git(clone, setHead);
  assert.equal(await local(clone, ["for-each-ref", stale]), "");
  assert.equal((await local(clone, ["rev-parse", "origin/main"])).trim(), main);
  assert.equal(
    await local(clone, ["symbolic-ref", "refs/remotes/origin/HEAD"]),
    "refs/remotes/origin/trunk\n",
  );

  const tip = await publish(branch);
  const exists = () => local(clone, ["cat-file", "-e", tip]);
  await assert.rejects(exists());
  assert.deepEqual(await unpushedChanges(git, clone, branch, ["b.txt"]), [
    "b.txt",
  ]);
  await exists();
  assert.deepEqual(ran(marker), new Set());
});
