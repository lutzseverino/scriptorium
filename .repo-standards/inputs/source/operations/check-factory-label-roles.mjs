import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  factoryLabelRolesPath,
  parseFactoryLabelRoles,
} from "./lib/factory-label-roles.mjs";
import { runLocalCheck } from "./lib/local-check.mjs";

runLocalCheck(
  "Factory label-role",
  (projectRoot) => {
    const path = join(projectRoot, factoryLabelRolesPath);
    const directory = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (directory && !directory.isDirectory())
      throw new Error("expected .github to be a directory");
    const entry = directory && lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return "No factory label-role overrides are configured.";
    if (!entry.isFile()) throw new Error("expected a regular file");
    parseFactoryLabelRoles(
      new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)),
    );
    return `${factoryLabelRolesPath} is valid.`;
  },
  (reason) =>
    `Correct ${factoryLabelRolesPath} to match the factory workflow rules: ${reason}`,
);
