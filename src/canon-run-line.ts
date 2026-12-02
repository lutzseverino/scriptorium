// Repo Canon owns the writer run line and payload shape.
// https://github.com/lutzseverino/repo-canon/blob/4e71d468302827f74788cf5f35aa23380a5730c8/docs/development/issue-contract-v5.md#canon-writer-run-line
export function canonRunLine(run: string): string {
  return `<!-- repo-canon:run ${JSON.stringify({ format: "repo-canon/run/v1", run })} -->`;
}
