import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("run-tests.sh", import.meta.url));

test("a tracked test file no runner owns fails before any test runs", () => {
  const root = mkdtempSync(join(tmpdir(), "run-tests-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "owned.test.mjs"), "process.exit(1);\n");
    writeFileSync(join(root, "orphan.test.js"), "");
    spawnSync("git", ["add", "owned.test.mjs", "orphan.test.js"], {
      cwd: root,
    });
    const result = spawnSync("bash", [runner], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "No test runner owns orphan.test.js\n");
    assert.doesNotMatch(result.stdout, /# (pass|fail)/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing git ls-files fails the run", () => {
  const root = mkdtempSync(join(tmpdir(), "run-tests-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "owned.test.mjs"), "");
    spawnSync("git", ["add", "owned.test.mjs"], { cwd: root });
    const bin = join(root, "bin");
    mkdirSync(bin);
    const git = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n[ "$1" = ls-files ] && exit 128\nexec ${git} "$@"\n`,
      { mode: 0o755 },
    );
    const result = spawnSync("bash", [runner], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(result.status, 128);
    assert.doesNotMatch(result.stdout, /# (pass|fail)/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repository with no tracked test files fails the run", () => {
  const root = mkdtempSync(join(tmpdir(), "run-tests-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const result = spawnSync("bash", [runner], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "No tracked test files found\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
