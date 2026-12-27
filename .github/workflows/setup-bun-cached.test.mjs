import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { executableCache } from "../../actions/setup-bun-cached/executable.mjs";

const actionUrl = new URL("../../actions/setup-bun-cached/action.yml", import.meta.url);

const assertCacheContract = (action) => {
  assert.match(action, /name: Setup Bun\n      id: setup-bun\n/u);
  const caches = action.split(/    - name: Restore Bun install cache[^\n]*\n/u).slice(1);
  assert.equal(caches.length, 2);
  for (const cache of caches) {
    assert.match(cache, /path: ~\/\.bun\/install\/cache/u);
    assert.ok(
      cache.includes(
        "key: bun-install-${{ runner.os }}-${{ steps.setup-bun.outputs.bun-version }}-${{ hashFiles('bun.lock') }}",
      ),
    );
    assert.ok(
      cache.includes(
        "restore-keys: |\n          bun-install-${{ runner.os }}-${{ steps.setup-bun.outputs.bun-version }}-\n",
      ),
    );
    assert.doesNotMatch(cache, /path:.*node_modules/u);
  }
  assert.match(caches[0], /if: inputs\.install-cache == 'actions' && inputs\.save != 'false'/u);
  assert.match(caches[0], /uses: actions\/cache@/u);
  assert.match(caches[1], /if: inputs\.install-cache == 'actions' && inputs\.save == 'false'/u);
  assert.match(caches[1], /uses: actions\/cache\/restore@/u);
};

test("both cache modes isolate packages by OS, installed Bun version and lockfile", async () => {
  assertCacheContract(await readFile(actionUrl, "utf8"));
});

test("rejects cache keys and fallbacks without the installed Bun version", async () => {
  const action = await readFile(actionUrl, "utf8");
  const version = "${{ steps.setup-bun.outputs.bun-version }}-";
  assert.equal(action.split(version).length - 1, 4);
  for (let occurrence = 0; occurrence < 4; occurrence += 1) {
    let seen = 0;
    const mutated = action.replaceAll(version, (match) => (seen++ === occurrence ? "" : match));
    assert.throws(() => assertCacheContract(mutated), assert.AssertionError);
  }
});

test("persistent runners opt out of the Actions cache explicitly, unknown modes fail", async () => {
  const action = await readFile(actionUrl, "utf8");
  assert.match(action, /  install-cache:\n[\s\S]*?    default: actions\n/u);
  assert.match(
    action,
    /- name: Check install cache mode\n      if: inputs\.install-cache != 'actions' && inputs\.install-cache != 'runner' && inputs\.install-cache != 'none'\n[\s\S]*?exit 1\n/u,
  );
  assert.ok(
    action.indexOf("Check install cache mode") < action.indexOf("Restore Bun install cache"),
  );
  assert.throws(
    () => assertCacheContract(action.replaceAll("inputs.install-cache == 'actions' && ", "")),
    assert.AssertionError,
  );
});

test("existing callers retain setup-bun caching and the install cache defaults", async () => {
  const action = await readFile(actionUrl, "utf8");
  for (const [input, value] of [
    ["executable-cache", "default"],
    ["install-cache", "actions"],
    ["save", '"true"'],
    ["bun-version-file", "package.json"],
  ]) {
    const definition = action.split(`\n  ${input}:\n`)[1].split(/\n(?:  \w|runs:)/u)[0];
    assert.ok(definition.trimEnd().endsWith(`default: ${value}`));
  }
  assert.ok(action.includes("if: inputs.executable-cache != 'default'\n      id: executable"));
  assert.ok(action.includes("no-cache: ${{ inputs.executable-cache != 'default' }}"));
  assertCacheContract(action);
});

test("executable keys and filenames match setup-bun for each supported runner", () => {
  for (const [platform, arch, key] of [
    ["linux", "x64", "bun-++M5JkKKwtfJyYMQ59pcS3IPcM8="],
    ["linux", "arm64", "bun-8r+RO2S2uHEEHPjJNhTisPFrQbc="],
    ["darwin", "arm64", "bun-2AoEa6Xehm+hFr9NtX0PK9tv8zE="],
    ["win32", "x64", "bun-ujRaukayypsULA1b/JYn6tHF+5A="],
  ]) {
    const result = executableCache("1.5.0", platform, arch, "home", true);
    assert.deepEqual(result, {
      key,
      version: "1.5.0",
      path: join("home", ".bun", "bin", platform === "win32" ? "bun.exe" : "bun"),
    });
    assert.notEqual(executableCache("1.5.1", platform, arch, "home", true).key, key);
  }
  assert.notEqual(
    executableCache("1.5.0", "linux", "x64", "home", true).key,
    executableCache("1.5.0", "linux", "x64", "home", false).key,
  );
  for (const version of ["latest", "1.x", "canary", undefined]) {
    assert.equal(executableCache(version, "linux", "x64", "home", true), undefined);
  }
});

test("hits, misses and restore errors all reach setup-bun for version verification", async () => {
  const action = await readFile(actionUrl, "utf8");
  const steps = action.split("\n    - name: ");
  const restore = steps.findIndex((step) => step.startsWith("Restore Bun executable\n"));
  assert.ok(restore > 0);
  assert.match(steps[restore], /continue-on-error: true\n +uses: actions\/cache\/restore@/u);
  assert.ok(steps[restore].includes("if: steps.executable.outputs.key != ''"));
  const setup = steps[restore + 1];
  assert.match(setup, /^Setup Bun\n +id: setup-bun\n +uses: oven-sh\/setup-bun@/u);
  assert.doesNotMatch(setup, /\bif:/u);
  assert.ok(setup.includes("bun-version-file: ${{ inputs.bun-version-file }}"));
  const save = steps[restore + 2];
  assert.match(save, /uses: actions\/cache\/save@/u);
  assert.ok(save.includes("inputs.executable-cache == 'warm' && github.ref == 'refs/heads/main'"));
  assert.ok(save.includes("steps.restore.outcome == 'success' && steps.restore.outputs.cache-hit != 'true'"));
  assert.ok(save.includes("steps.setup-bun.outputs.bun-version == steps.executable.outputs.version"));
  for (const step of [steps[restore], save]) {
    assert.ok(step.includes("path: ${{ steps.executable.outputs.path }}"));
    assert.ok(step.includes("key: ${{ steps.executable.outputs.key }}"));
  }
});
