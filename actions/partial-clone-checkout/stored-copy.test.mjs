import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { gitServer } from "./slow-git-server.mjs";

const script = fileURLToPath(new URL("./stored-copy.sh", import.meta.url));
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
  const root = mkdtempSync(join(tmpdir(), "stored-copy-"));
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
  const store = join(temp, "store");
  const make = (ref) => run("bash", [script, "make", store], {
    RUNNER_TEMP: temp, SERVER_URL: url, REPOSITORY: "owner/repository", REF: ref, TOKEN: token,
  });
  return { root, git, merge, temp, store, url: `${url}/owner/repository`, authorizations, make };
};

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

const assertComplete = (git, root, directory) => {
  assert.equal(git("-C", directory, "status", "--porcelain"), "");
  assert.equal(readdirSync(directory).filter((name) => name.startsWith("file-")).length, 120);
  assert.equal(git("-C", directory, "rev-list", "--count", "HEAD"), "4");
  assert.equal(git("-C", directory, "rev-parse", "--is-shallow-repository"), "false");
  git("-C", directory, "fsck");
  git("-C", directory, "gc", "-q", "--prune=now");
  git("-C", directory, "-c", "remote.origin.url=/nonexistent", "archive", "-o", join(root, "all.tar"), "HEAD");
};

test("a checkout of the stored commit asks for no file and is complete without the copy", async (t) => {
  const { root, git, merge, temp, store, url, authorizations, make } = await setup(t);
  const made = await make(merge);
  assert.equal(made.code, 0, made.stderr);
  assert.deepEqual(readdirSync(temp), ["store"]);
  assert.deepEqual([...authorizations], [`basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`]);
  assert.ok(!`${made.stdout}${made.stderr}`.includes(token));
  assert.ok(!readFileSync(join(store, "config"), "utf8").includes("extraheader"), "the copy holds no login");

  const directory = join(root, "checkout");
  const files = await checkout(directory, url, merge, { GIT_ALTERNATE_OBJECT_DIRECTORIES: `${store}/objects` });
  assert.equal(files.code, 0, files.stderr);
  const adopted = await run("bash", [script, "adopt", store, directory]);
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.ok(existsSync(join(store, "objects")), "the checkout's clean-up still names the directory");
  rmSync(store, { recursive: true });
  assertComplete(git, root, directory);
});

test("a checkout of a newer commit takes the rest from the server", async (t) => {
  const { root, git, merge, store, url, make } = await setup(t);
  assert.equal((await make(git("-C", join(root, "source"), "rev-parse", "main~1"))).code, 0);
  const directory = join(root, "checkout");
  const env = { GIT_ALTERNATE_OBJECT_DIRECTORIES: `${store}/objects` };
  // The copy is older than the commit: without a download files are missing.
  assert.notEqual((await checkout(directory, url, merge, env)).code, 0);
  const files = await run("git", ["-C", directory, "checkout", "-q", "--force", "refs/remotes/pull/1/merge"], env);
  assert.equal(files.code, 0, files.stderr);
  assert.equal((await run("bash", [script, "adopt", store, directory])).code, 0);
  rmSync(store, { recursive: true });
  assertComplete(git, root, directory);
});

test("without the copy the files are missing until they are asked for", async (t) => {
  const { root, merge, url } = await setup(t);
  const files = await checkout(join(root, "checkout"), url, merge, { GIT_ALTERNATE_OBJECT_DIRECTORIES: "" });
  assert.notEqual(files.code, 0);
});

test("a copy that cannot be downloaded fails, so nothing is saved", async (t) => {
  const { merge, make } = await setup(t, { mode: "broken" });
  assert.notEqual((await make(merge)).code, 0);
});

for (const [name, damage] of [
  ["shortened", (file) => { chmodSync(file, 0o644); truncateSync(file, 200); }],
  ["missing", (file) => rmSync(file)],
]) {
  test(`a copy with a ${name} package is not used`, async (t) => {
    const { merge, store, make } = await setup(t);
    assert.equal((await make(merge)).code, 0);
    assert.equal((await run("bash", [script, "check", store])).code, 0);
    const packs = join(store, "objects", "pack");
    for (const file of readdirSync(packs).filter((entry) => entry.endsWith(".pack"))) {
      const kept = join(packs, `${file}.kept`);
      copyFileSync(join(packs, file), kept);
      damage(join(packs, file));
      assert.notEqual((await run("bash", [script, "check", store])).code, 0, file);
      rmSync(join(packs, file), { force: true });
      renameSync(kept, join(packs, file));
    }
    assert.equal((await run("bash", [script, "check", store])).code, 0);
  });
}

for (const [name, object] of [
  ["file", "refs/stored/tip:folder/nested"],
  ["folder", "refs/stored/tip:folder"],
  ["file list", "refs/stored/tip^{tree}"],
  ["commit", "refs/stored/tip"],
]) {
  test(`a copy that lacks one ${name} is not used`, async (t) => {
    const { root, git } = await setup(t);
    const source = join(root, "source");
    mkdirSync(join(source, "folder"));
    writeFileSync(join(source, "folder", "nested"), "nested");
    git("-C", source, "add", ".");
    git("-C", source, "commit", "-qm", "folder");
    git("-C", source, "update-ref", "refs/stored/tip", "HEAD");
    // Single objects, so that one can go.
    const store = join(root, "loose");
    git("init", "-q", "--bare", store);
    git("-C", store, "-c", "fetch.unpackLimit=100000", "fetch", "-q", source, "+refs/stored/tip:refs/stored/tip");
    assert.equal((await run("bash", [script, "check", store])).code, 0);
    const id = git("-C", store, "rev-parse", object);
    rmSync(join(store, "objects", id.slice(0, 2), id.slice(2)), { force: true });
    assert.notEqual((await run("bash", [script, "check", store])).code, 0);
  });
}

test("after a failed attempt the next one starts empty and completes", async (t) => {
  const { root, git, merge, store, url, make } = await setup(t);
  assert.equal((await make(git("-C", join(root, "source"), "rev-parse", "main~1"))).code, 0);
  const directory = join(root, "checkout");
  const env = { GIT_ALTERNATE_OBJECT_DIRECTORIES: `${store}/objects` };
  assert.notEqual((await checkout(directory, url, merge, env)).code, 0);
  assert.equal((await run("bash", [script, "discard", store, directory])).code, 0);
  assert.ok(!existsSync(store) && !existsSync(join(directory, ".git")));
  await checkout(directory, url, merge, {});
  const next = await run("git", ["-C", directory, "checkout", "-q", "--force", "refs/remotes/pull/1/merge"]);
  assert.equal(next.code, 0, next.stderr);
  assertComplete(git, root, directory);
});
