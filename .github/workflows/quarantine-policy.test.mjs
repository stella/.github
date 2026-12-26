import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const workflowFiles = ["quarantine-policy.yml", "quarantine-prune.yml"];
const parseYaml = (file) =>
  JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))",
        file,
      ],
      { encoding: "utf8" },
    ),
  );
const defaults = workflowFiles.map((name) => {
  const workflow = parseYaml(fileURLToPath(new URL(name, import.meta.url)));
  return workflow.on.workflow_call.inputs["bun-roots"].default;
});
const checkEntry = fileURLToPath(
  new URL("../actions/quarantine-policy/check.ts", import.meta.url),
);
// prune-paths and allowed-path-regex name only the quarantine files a
// repository tracks: the commit step stages each one.
const output = (sparse, pruned) =>
  `sparse-checkout<<BUN_ROOTS_OUTPUT\n${sparse}\nBUN_ROOTS_OUTPUT\n` +
  `prune-paths<<BUN_ROOTS_OUTPUT\n${pruned}\nBUN_ROOTS_OUTPUT\n` +
  `allowed-path-regex=^(${pruned.replaceAll(".", "\\.")})$\n`;
const rootBunSparse = "bun.lock\nbunfig.toml\npackage.json\n.npmrc";

const runCli = (root, bunRoots) => {
  const output = join(root, "github-output");
  const result = spawnSync("bun", [checkEntry, "--bun-roots-output"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, BUN_ROOTS: bunRoots, GITHUB_OUTPUT: output },
  });
  return {
    ...result,
    output: result.status === 0 ? readFileSync(output, "utf8") : undefined,
  };
};

test("the self-hosted startup allowance leaves enforcement steps bounded", () => {
  const workflow = parseYaml(fileURLToPath(new URL("quarantine-policy.yml", import.meta.url)));
  const job = workflow.jobs.enforce;
  const labels = job["runs-on"].slice(3, -2).trim();
  const budget = job["timeout-minutes"].match(
    /^\$\{\{ contains\((.+), 'self-hosted'\) && (\d+) \|\| (\d+) \}\}$/,
  );
  assert.ok(budget);
  assert.equal(budget[1], labels);
  assert.ok(Number(budget[2]) > Number(budget[3]));
  assert.equal(Number(budget[3]), 10);
  const checks = job.steps.filter((step) => step.name?.startsWith("Enforce "));
  assert.equal(checks.length, 2);
  for (const step of checks) {
    assert.equal(step["timeout-minutes"], Number(budget[3]), step.name);
  }
});

test("workflow Bun root defaults drive automatic CLI discovery", () => {
  assert.deepEqual(defaults, ["", ""], "both workflows must default to empty");

  for (const [name, files, expected] of [
    [
      "Cargo",
      {
        "Cargo.lock": "version = 3\n",
        ".cargo/quarantine.toml": "excludes = []\n",
      },
      output("", ".cargo/quarantine.toml"),
    ],
    [
      "pnpm",
      {
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "pnpm-workspace.yaml": "minimumReleaseAge: 7200\n",
      },
      output("", "pnpm-workspace.yaml"),
    ],
    [
      "root Bun",
      { "bun.lock": '{"packages":{}}', "bunfig.toml": "[install]\n" },
      output(rootBunSparse, "bunfig.toml"),
    ],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "quarantine-workflow-default-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      for (const [file, body] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), body);
      }
      spawnSync("git", ["add", ...Object.keys(files)], { cwd: root });
      const result = runCli(root, defaults[0]);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      assert.equal(result.output, expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("an explicit root still fails closed without a tracked root Bun lock", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-explicit-root-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "Cargo.lock"), "version = 3\n");
    spawnSync("git", ["add", "Cargo.lock"], { cwd: root });
    const result = runCli(root, ".");
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /invalid Bun root "\.": bun\.lock is not tracked/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
