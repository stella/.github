import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { gitServer } from "./slow-git-server.mjs";

const script = fileURLToPath(new URL("./files-first.sh", import.meta.url));
const token = "s3cr3t-value";
const base = {
  PATH: process.env.PATH,
  HOME: tmpdir(),
  LC_ALL: "C",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const run = (command, args, env = {}) => new Promise((resolve) => {
  execFile(command, args, { env: { ...base, ...env } }, (error, stdout, stderr) =>
    resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
});

// Three commits on main, a branch, and a merge commit that no branch holds,
// as a pull request has it.
const setup = async (t, delivery = { mode: "normal" }) => {
  const root = mkdtempSync(join(tmpdir(), "files-first-"));
  const git = (...args) => execFileSync("git", args, { env: base, stdio: "pipe" }).toString().trim();
  const source = join(root, "source");
  git("init", "-q", "-b", "main", source);
  const commit = (from) => {
    for (let i = from; i < from + 40; i += 1) writeFileSync(join(source, `file-${i}`), randomBytes(3000));
    git("-C", source, "add", ".");
    git("-C", source, "commit", "-qm", `files ${from}`);
  };
  commit(0);
  git("-C", source, "checkout", "-qb", "change");
  commit(40);
  git("-C", source, "checkout", "-q", "main");
  commit(80);
  git("-C", source, "checkout", "-q", "--detach");
  git("-C", source, "merge", "-q", "--no-ff", "-m", "merge", "change");
  const merge = git("-C", source, "rev-parse", "HEAD");
  git("-C", source, "update-ref", "refs/pull/1/merge", merge);
  const bare = join(root, "owner", "repository");
  git("clone", "-q", "--mirror", source, bare);
  for (const name of ["allowFilter", "allowAnySHA1InWant"]) git("-C", bare, "config", `uploadpack.${name}`, "true");
  const server = gitServer(root, delivery);
  const authorizations = new Set();
  server.on("request", (request) => authorizations.add(request.headers.authorization));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const temp = join(root, "temp");
  mkdirSync(temp);
  const url = `http://127.0.0.1:${server.address().port}`;
  const fetch = (limit = "20") => run("bash", [script, "fetch"], {
    RUNNER_TEMP: temp, SERVER_URL: url, REPOSITORY: "owner/repository", REF: merge, TOKEN: token, LIMIT_SECONDS: limit,
  });
  return { root, git, merge, temp, url: `${url}/owner/repository`, authorizations, fetch };
};

const storeOf = ({ stdout }) => stdout.match(/^store=(.+)\n$/u)?.[1];

// The same two downloads as actions/checkout with full history.
const checkout = async (directory, url, sha, env) => {
  const step = (...args) => run("git", ["-C", directory, ...args], env);
  await run("git", ["init", "-q", directory]);
  await step("remote", "add", "origin", url);
  const history = await step(
    "fetch", "-q", "--no-tags", "--prune", "--filter=blob:none", "origin",
    "+refs/heads/*:refs/remotes/origin/*", `+${sha}:refs/remotes/pull/1/merge`,
  );
  assert.equal(history.code, 0, history.stderr);
  // Files that are not here already may not be asked for.
  return run("git", ["-C", directory, "checkout", "-q", "--force", "refs/remotes/pull/1/merge"], {
    ...env, GIT_NO_LAZY_FETCH: "1",
  });
};

test("the checkout takes its files from the package and is complete without it", async (t) => {
  const { root, git, merge, url, authorizations, fetch } = await setup(t);
  const result = await fetch();
  const store = storeOf(result);
  assert.ok(store, result.stderr);
  assert.deepEqual([...authorizations], [`basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`]);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(token));

  const directory = join(root, "checkout");
  const files = await checkout(directory, url, merge, { GIT_ALTERNATE_OBJECT_DIRECTORIES: `${store}/objects` });
  assert.equal(files.code, 0, files.stderr);
  const adopted = await run("bash", [script, "adopt", store, directory]);
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.ok(existsSync(join(store, "objects")), "the checkout's clean-up still names the directory");
  rmSync(store, { recursive: true });

  assert.equal(git("-C", directory, "status", "--porcelain"), "");
  assert.equal(readdirSync(directory).filter((name) => name.startsWith("file-")).length, 120);
  assert.equal(git("-C", directory, "rev-list", "--count", "HEAD"), "4");
  assert.equal(git("-C", directory, "rev-parse", "--is-shallow-repository"), "false");
  git("-C", directory, "fsck");
  git("-C", directory, "gc", "-q", "--prune=now");
  git("-C", directory, "-c", "remote.origin.url=/nonexistent", "archive", "-o", join(root, "all.tar"), "HEAD");
});

test("without the package the files are missing until they are asked for", async (t) => {
  const { root, merge, url } = await setup(t);
  const files = await checkout(join(root, "checkout"), url, merge, { GIT_ALTERNATE_OBJECT_DIRECTORIES: "" });
  assert.notEqual(files.code, 0);
});

for (const mode of ["hang", "broken"]) {
  test(`a download that ends in "${mode}" leaves nothing behind and does not fail`, { timeout: 20_000 }, async (t) => {
    const { temp, fetch } = await setup(t, { mode });
    const result = await fetch("2");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.deepEqual(readdirSync(temp), []);
  });
}

test("a package that cannot be moved fails the step", async (t) => {
  const { root, fetch } = await setup(t);
  const store = storeOf(await fetch());
  const adopted = await run("bash", [script, "adopt", store, join(root, "nothing-here")]);
  assert.notEqual(adopted.code, 0);
});
