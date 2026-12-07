import { registerHooks } from "node:module";

const status = new URL("../../src/status-command.ts", import.meta.url).href;
const watch = new URL("../../src/watch.ts", import.meta.url).href;
const observation = `
  import { once } from "node:events";
  import { observe as read } from ${JSON.stringify(status)};

  export async function observe(...args) {
    process.stderr.write("observing\\n");
    await once(process.stdin, "data");
    return read(...args);
  }
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (context.parentURL === watch && result.url === status)
      return {
        url: `data:text/javascript,${encodeURIComponent(observation)}`,
        shortCircuit: true,
      };
    return result;
  },
});

// Let the driver confirm distinct signal deliveries without adding a signal
// listener that would itself suppress the process's default exit behavior.
const emit = process.emit;
process.emit = function (event, ...args) {
  const handled = emit.call(this, event, ...args);
  if (["SIGINT", "SIGTERM", "SIGHUP"].includes(event))
    process.stderr.write(`${event}\n`);
  return handled;
};
