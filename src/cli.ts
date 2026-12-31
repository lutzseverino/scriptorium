// The `scriptorium` command: assignments in local repositories, run on demand.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import * as engine from "./assignments/engine.ts";
import { label, openStore, stateHome } from "./assignments/store.ts";
import { tick } from "./assignments/tick.ts";
import { show, showText, status, statusText } from "./assignments/view.ts";

const usage = `Usage:
  scriptorium status
  scriptorium show <A>
  scriptorium submit [--local <repository>] --input - [--urgent]
  scriptorium wait <A>
  scriptorium expect <root> --until <time> --text <event> [--file <path>] | --clear
  scriptorium handled <A> --if-current <run>
  scriptorium ask <outcome> --text <question>
  scriptorium answer <Q> --text <reply>
  scriptorium resume <A> [--text <instruction>]
  scriptorium hold <A or group> --reason <why>
  scriptorium release <A or group>
  scriptorium urgent <A> [--withdraw]
  scriptorium cancel <A> --reason <why>
  scriptorium note <root> --text <choice and reason>
  scriptorium reply <root> [--closing] --text <message>
  scriptorium delivered [<root>]
  scriptorium takeover <root> --if-current <number>
  scriptorium tick
Every command accepts --json. --text - reads stdin.`;

async function main(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        local: { type: "string" },
        input: { type: "string" },
        urgent: { type: "boolean" },
        withdraw: { type: "boolean" },
        closing: { type: "boolean" },
        until: { type: "string" },
        file: { type: "string" },
        clear: { type: "boolean" },
        text: { type: "string" },
        reason: { type: "string" },
        "if-current": { type: "string" },
      },
    });
  } catch (error) {
    throw new engine.Refusal(`${(error as Error).message}\n${usage}`, {
      cause: error,
    });
  }
  const { values, positionals } = parsed;
  const [command = "status", target, ...extra] = positionals;
  if (values.help) {
    console.log(usage);
    return;
  }
  if (extra.length > 0)
    throw new engine.Refusal(`unexpected argument ${extra[0]}\n${usage}`);

  const store = openStore(stateHome(process.env));
  const caller = process.env.SCRIPTORIUM_SESSION || null;
  const session = () => {
    if (!caller)
      throw new engine.Refusal(
        "SCRIPTORIUM_SESSION is not set, so results would have no conversation to return to",
      );
    return caller;
  };
  const need = (value: string | undefined, name: string) => {
    const text =
      value === "-" ? readFileSync(0, "utf8").trim() : (value ?? "").trim();
    if (text === "") throw new engine.Refusal(`${command} needs ${name}`);
    return text;
  };
  const print = (id: number) => {
    const view = show(store, id, caller);
    console.log(
      values.json
        ? JSON.stringify(view, null, 2)
        : showText(view, command === "show"),
    );
  };
  const printStatus = () => {
    const ticking = store.watched();
    const view = status(store, caller, ticking);
    console.log(
      values.json ? JSON.stringify(view, null, 2) : statusText(view, ticking),
    );
  };
  const id = () => engine.parseId(target);

  try {
    switch (command) {
      case "status":
        printStatus();
        return;
      case "show":
        print(id());
        return;
      case "submit": {
        const { assignment, existing } = engine.submit(
          store,
          session(),
          engine.parseSubmission(need(values.input, "--input -")),
          { local: values.local, urgent: values.urgent },
        );
        if (existing && !values.json)
          console.log(`Already accepted as ${label(assignment.id)}.`);
        print(assignment.id);
        return;
      }
      case "wait":
        await engine.wait(store, id(), caller);
        print(id());
        return;
      case "expect":
        engine.expect(
          store,
          session(),
          id(),
          values.clear
            ? undefined
            : {
                text: need(values.text, "--text"),
                until: need(values.until, "--until"),
                file: values.file,
              },
        );
        print(id());
        return;
      case "ask":
        engine.ask(store, session(), id(), need(values.text, "--text"));
        print(id());
        return;
      case "handled":
        engine.handled(
          store,
          session(),
          id(),
          Number(need(values["if-current"], "--if-current")),
        );
        print(id());
        return;
      case "answer":
        print(
          engine.answer(
            store,
            session(),
            target ?? "",
            need(values.text, "--text"),
          ),
        );
        return;
      case "resume":
        await engine.resume(
          store,
          session(),
          id(),
          values.text === undefined ? null : need(values.text, "--text"),
        );
        print(id());
        return;
      case "hold":
      case "release":
        engine.hold(
          store,
          session(),
          need(target, "an assignment or group"),
          command === "hold" ? need(values.reason, "--reason") : null,
        );
        printStatus();
        return;
      case "urgent":
        engine.urgent(store, session(), id(), !values.withdraw);
        print(id());
        return;
      case "cancel":
        await engine.cancel(
          store,
          session(),
          id(),
          need(values.reason, "--reason"),
        );
        print(id());
        return;
      case "note":
        engine.note(store, session(), id(), need(values.text, "--text"));
        print(id());
        return;
      case "reply":
        engine.reply(
          store,
          session(),
          id(),
          need(values.text, "--text"),
          values.closing === true,
        );
        print(id());
        return;
      case "delivered": {
        const confirmed = engine.delivered(
          store,
          session(),
          target === undefined ? null : id(),
        );
        console.log(
          values.json
            ? JSON.stringify({ version: 1, delivered: confirmed })
            : confirmed.length
              ? `Delivered: ${confirmed.join(", ")}`
              : "Nothing was waiting for confirmation.",
        );
        return;
      }
      case "takeover": {
        const expected = Number(need(values["if-current"], "--if-current"));
        if (!Number.isInteger(expected))
          throw new engine.Refusal("--if-current takes a session number");
        engine.takeover(store, session(), id(), expected);
        print(id());
        return;
      }
      case "tick":
        await tick(store);
        return;
      default:
        throw new engine.Refusal(`unknown command ${command}\n${usage}`);
    }
  } finally {
    store.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`scriptorium: ${(error as Error).message}`);
  process.exitCode = error instanceof engine.Refusal ? 2 : 1;
}
