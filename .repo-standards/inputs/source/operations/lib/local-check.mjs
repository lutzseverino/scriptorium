import { readFileSync } from "node:fs";

export function runLocalCheck(name, validate, correction) {
  try {
    const request = JSON.parse(readFileSync(0, "utf8"));
    if (
      request?.format !== "repo-standards/operation/v2" ||
      request.operation?.phase !== "checks" ||
      typeof request.projectRoot !== "string" ||
      !request.projectRoot
    ) {
      throw new Error(
        `${name} validation requires a checks operation with a project root.`,
      );
    }

    let status = "passed";
    let message;
    try {
      message = validate(request.projectRoot);
    } catch (error) {
      status = "failed";
      message = correction(error.message);
    }
    process.stdout.write(
      `${JSON.stringify({ format: "repo-standards/result/v2", status, message })}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
