import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { FAKE_GH, isolatedGitEnv } from "../actions/signed-commit/fake-gh.mjs";

const workflow = readFileSync(
  new URL("./quarantine-prune.yml", import.meta.url),
  "utf8",
);

const job = (name) => {
  const start = workflow.indexOf(`  ${name}:\n`);
  assert.notEqual(start, -1, `missing ${name} job`);
  const remainder = workflow.slice(start + `  ${name}:\n`.length);
  const nextJob = remainder.search(/^  [a-z][a-z-]+:/m);
  const end =
    nextJob === -1 ? undefined : start + `  ${name}:\n`.length + nextJob;
  return workflow.slice(start, end);
};

const steps = (jobBlock) => {
  const starts = [...jobBlock.matchAll(/^      - /gm)].map(
    ({ index }) => index,
  );
  return starts.map((start, index) => jobBlock.slice(start, starts[index + 1]));
};

test("the repository-scoped app token is exposed only to the signed-commit step", () => {
  const tokenAction = "uses: actions/create-github-app-token@";
  const tokenReference = "${{ steps.app-token.outputs.token }}";
  const proposeSteps = steps(job("propose"));
  const tokenIndex = proposeSteps.findIndex((step) =>
    step.includes(tokenAction),
  );

  assert.equal(
    workflow.split(tokenAction).length - 1,
    1,
    "the token action must occur exactly once in the workflow",
  );
  assert.notEqual(tokenIndex, -1, "the token step must be in the propose job");

  const tokenStep = proposeSteps[tokenIndex];
  assert.match(tokenStep, /\n {8}id: app-token$/m);
  assert.match(
    tokenStep,
    /\n {10}owner: \$\{\{ github\.repository_owner \}\}$/m,
  );
  assert.match(
    tokenStep,
    /\n {10}repositories: \$\{\{ github\.event\.repository\.name \}\}$/m,
  );
  assert.match(tokenStep, /\n {10}permission-contents: write$/m);
  assert.match(tokenStep, /\n {10}permission-pull-requests: write$/m);

  const signedCommitStep = proposeSteps[tokenIndex + 1];
  assert.ok(signedCommitStep, "the token step must have a following step");
  assert.match(
    signedCommitStep,
    /uses: \.\/\.quarantine-policy\/\.github\/actions\/signed-commit/,
  );
  assert.match(
    signedCommitStep,
    /\n {10}token: \$\{\{ steps\.app-token\.outputs\.token \}\}$/m,
  );

  assert.equal(
    workflow.split(tokenReference).length - 1,
    1,
    "only the signed-commit step may reference the token output",
  );
});

test("every prune consumer uses the path list derived from the Bun roots", () => {
  const prepare = job("prepare");
  const propose = job("propose");
  assert.match(
    prepare,
    /prune-paths: \$\{\{ steps\.bun-roots\.outputs\.prune-paths \}\}/,
  );
  assert.match(
    prepare,
    /QUARANTINE_PATHS: \$\{\{ steps\.bun-roots\.outputs\.prune-paths \}\}/,
  );
  assert.match(prepare, /if \[ -z "\$QUARANTINE_PATHS" \]; then/);
  assert.match(prepare, /git diff --quiet -- "\$\{quarantine_paths\[@\]\}"/);
  assert.match(prepare, /git diff --binary -- "\$\{quarantine_paths\[@\]\}"/);
  assert.match(
    propose,
    /ALLOWED_PATH_REGEX: \$\{\{ needs\.prepare\.outputs\.allowed-path-regex \}\}/,
  );
  assert.match(propose, /grep -Ev "\$ALLOWED_PATH_REGEX"/);
  assert.match(
    propose,
    /paths: \$\{\{ needs\.prepare\.outputs\.prune-paths \}\}/,
  );
  assert.doesNotMatch(workflow, /git diff --(?:quiet|binary) -- bunfig\.toml/);
});

const policyCheck = fileURLToPath(
  new URL("../actions/quarantine-policy/check.ts", import.meta.url),
);
const commitScript = fileURLToPath(
  new URL("../actions/signed-commit/commit.sh", import.meta.url),
);

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const sh = (cwd, command, args, env = {}) =>
  spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...isolatedGitEnv, ...env },
  });

const ok = (result) => {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

// The prepare job's commands, then the signed-commit step, over a Bun-only
// repository: no pnpm or Cargo quarantine file exists for a pathspec to name.
test("a Bun-only repository prunes and commits through the prune paths it tracks", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-prune-"));
  roots.push(root);
  const repo = join(root, "repo");
  const state = join(root, "state");
  const bin = join(root, "bin");
  for (const directory of [repo, state, bin]) mkdirSync(directory);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);

  writeFileSync(join(repo, "package.json"), '{ "name": "fixture" }\n');
  writeFileSync(join(repo, "bun.lock"), '{ "lockfileVersion": 1 }\n');
  writeFileSync(
    join(repo, "bunfig.toml"),
    `[install]
minimumReleaseAge = 432000
minimumReleaseAgeExcludes = [
  "third-party", # quarantine-expires: 2020-01-01T00:00:00.000Z
]
`,
  );
  ok(sh(repo, "git", ["init", "-q", "-b", "main"]));
  ok(sh(repo, "git", ["add", "-A"]));
  ok(
    sh(repo, "git", [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "base",
    ]),
  );

  const outputs = join(state, "outputs");
  writeFileSync(outputs, "");
  ok(
    sh(repo, "bun", [policyCheck, "--bun-roots-output"], {
      GITHUB_OUTPUT: outputs,
      BUN_ROOTS: "",
    }),
  );
  const prunePaths = /^prune-paths<<(\w+)\n([\s\S]*?)\n\1$/mu
    .exec(readFileSync(outputs, "utf8"))
    ?.at(2);
  assert.ok(prunePaths, "the prepare step must output prune-paths");

  ok(sh(repo, "bun", [policyCheck, "--prune"], { BUN_ROOTS: "" }));
  assert.equal(
    sh(repo, "git", ["diff", "--quiet", "--", ...prunePaths.split("\n")])
      .status,
    1,
    "the prune must change the tracked bunfig",
  );

  writeFileSync(join(state, "refs"), "");
  writeFileSync(join(state, "gh.log"), "");
  const commit = sh(repo, "bash", ["-eo", "pipefail", commitScript], {
    PATH: `${bin}:${process.env.PATH}`,
    GH_TOKEN: "fixture-token",
    GITHUB_REPOSITORY: "stella/example",
    GITHUB_OUTPUT: outputs,
    GITHUB_STEP_SUMMARY: join(state, "summary.md"),
    FAKE_GH_LOG: join(state, "gh.log"),
    FAKE_GH_DIR: state,
    ACTION_PATH: join(root, "action"),
    MODE: "refresh-pr",
    BRANCH: "chore/prune-quarantine-excludes",
    BASE: "main",
    PATHS: prunePaths,
    COMMIT_MESSAGE: "chore(deps): remove expired quarantine excludes",
    PR_TITLE: "chore(deps): remove expired quarantine excludes",
    PR_BODY: "Expired temporary exceptions are removed.",
  });
  assert.equal(commit.status, 0, commit.stderr);
  const request = JSON.parse(
    readFileSync(join(state, "request-1.json"), "utf8"),
  );
  assert.deepEqual(
    request.variables.input.fileChanges.additions.map(({ path }) => path),
    ["bunfig.toml"],
  );
  assert.equal(prunePaths, "bunfig.toml");
});
