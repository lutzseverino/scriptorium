import { execFile, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";

type Request = { id: number; cwd: string; args: string[] };
type Reply = { id: number; stdout: string; error?: string };

// Fork Git out of a small process so the host suite's heap does not add
// overhead to every Git launch. The worker runs the original args and cwd.
export function fixtureGit(env: NodeJS.ProcessEnv) {
  let child: ChildProcess | undefined;
  let nextId = 0;
  const pending = new Map<number, PromiseWithResolvers<string>>();

  function start() {
    const worker = fork(new URL(import.meta.url), {
      env,
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const failPending = (error: Error) => {
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    };
    worker.on("error", failPending);
    worker.on("disconnect", () =>
      failPending(new Error("the Git fixture worker disconnected")),
    );
    worker.on("message", ({ id, stdout, error }: Reply) => {
      const request = pending.get(id);
      pending.delete(id);
      if (error === undefined) request?.resolve(stdout);
      else request?.reject(new Error(error));
    });
    return worker;
  }

  return {
    run(cwd: string, args: string[]) {
      child ??= start();
      const id = nextId++;
      const request = Promise.withResolvers<string>();
      pending.set(id, request);
      child.send({ id, cwd, args } satisfies Request, (error) => {
        if (!error) return;
        pending.delete(id);
        request.reject(error);
      });
      return request.promise;
    },
    async close() {
      if (!child?.connected) return;
      const exit = once(child, "exit");
      child.disconnect();
      await exit;
    },
  };
}

if (process.argv[1] === import.meta.filename) {
  process.on("message", ({ id, cwd, args }: Request) => {
    execFile("git", args, { cwd, encoding: "utf8" }, (error, stdout) => {
      process.send!({ id, stdout, error: error?.message } satisfies Reply);
    });
  });
}
