import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { gitServer } from "./slow-git-server.mjs";

const script = fileURLToPath(new URL("./limit-attempt.sh", import.meta.url));
const linux = { skip: process.platform !== "linux" && "needs /proc", timeout: 60_000 };
const secret = "s3cr3t-value";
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
const linePattern =
  /^git(?: checkout| fetch| submodule)?: (?:download \d+ runs for \d+s, (?:\d+|unknown) bytes|ended download \d+ after \d+s and (?:\d+|unknown) bytes, limit \d+s)$/u;

const setup = async (t, delivery) => {
  const root = mkdtempSync(join(tmpdir(), "limit-attempt-"));
  const git = (...args) => execFileSync("git", args, { env: base, stdio: "pipe" }).toString();
  const source = join(root, "source");
  git("init", "-q", "-b", "main", source);
  for (let i = 0; i < 100; i += 1) writeFileSync(join(source, `file-${i}`), randomBytes(3000));
  git("-C", source, "add", ".");
  git("-C", source, "commit", "-qm", "files");
  git("clone", "-q", "--bare", source, join(root, "repository.git"));
  for (const name of ["allowFilter", "allowAnySHA1InWant"]) {
    git("-C", join(root, "repository.git"), "config", `uploadpack.${name}`, "true");
  }
  const server = gitServer(root, delivery);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, git, url: `http://user:${secret}@127.0.0.1:${server.address().port}/repository.git` };
};

const watch = (root, limit, env = base) => {
  const mark = join(root, `mark-${randomBytes(4).toString("hex")}`);
  mkdirSync(mark);
  let log = "";
  const child = spawn("bash", [script, mark, String(limit)], { env });
  child.stdout.on("data", (data) => { log += data; });
  child.stderr.on("data", (data) => { log += data; });
  const closed = once(child, "close").then(([code]) => ({ code, log }));
  return { mark, closed };
};

// One attempt: like actions/checkout, one marked process that runs git.
const attempt = (commands, mark) => new Promise((resolve) => {
  const env = { ...base, API_TOKEN: secret, ...(mark && { CHECKOUT_ATTEMPT: mark }) };
  execFile("bash", ["-c", commands], { env }, (error, stdout, stderr) =>
    resolve({ code: error?.code ?? 0, stderr }));
});

const checkout = (directory, url) => `
  set -e
  [ -d '${directory}/.git' ] || { git init -q '${directory}'; git -C '${directory}' remote add origin '${url}'; }
  cd '${directory}'
  git -c http.extraheader='Authorization: ${secret}' fetch -q --filter=blob:none origin '+refs/heads/*:refs/remotes/origin/*'
  git checkout -q --force origin/main
`;

const locks = (directory) => readdirSync(join(directory, ".git"), { recursive: true })
  .filter((name) => name.endsWith(".lock"));

const assertComplete = (git, directory) => {
  assert.equal(readdirSync(directory).filter((name) => name.startsWith("file-")).length, 100);
  assert.equal(git("-C", directory, "status", "--porcelain"), "");
  git("-C", directory, "fsck");
};

for (const [mode, name] of [["hang", "never answers"], ["slow", "is slow but alive"]]) {
  test(`a server that ${name}: the first attempt ends, the second completes`, linux, async (t) => {
    const delivery = { mode, pause: 700 };
    const { root, git, url } = await setup(t, delivery);
    const directory = join(root, "checkout");
    const { mark, closed } = watch(root, 2);
    const first = await attempt(checkout(directory, url), mark);
    assert.notEqual(first.code, 0);
    assert.deepEqual(locks(directory), []);
    // Git may leave a partial pack behind; it must not disturb what follows.
    writeFileSync(join(directory, ".git/objects/pack/tmp_pack_partial"), randomBytes(5000));

    const { code, log } = await closed;
    assert.equal(code, 0);
    assert.match(log, /^git checkout: ended download \d+ after \ds and \d+ bytes, limit 2s$/mu);

    // The second attempt has no mark: the same slow server may take its time.
    if (mode === "hang") delivery.mode = "normal";
    const second = await attempt(checkout(directory, url));
    assert.equal(second.code, 0, second.stderr);
    assertComplete(git, directory);
  });
}

for (const mode of ["hang", "slow"]) {
  test(`a server that is ${mode === "hang" ? "silent" : "slow"} twice: two attempts end, the last completes`, linux, async (t) => {
    const delivery = { mode, pause: 700 };
    const { root, git, url } = await setup(t, delivery);
    const directory = join(root, "checkout");
    // The second attempt has more time, and still less than the server needs.
    for (const limit of [2, 3]) {
      const { mark, closed } = watch(root, limit);
      const ended = await attempt(checkout(directory, url), mark);
      assert.notEqual(ended.code, 0);
      assert.deepEqual(locks(directory), []);
      assert.match((await closed).log, new RegExp(`^git checkout: ended download \\d+ after \\ds and \\d+ bytes, limit ${limit}s$`, "mu"));
    }
    if (mode === "hang") delivery.mode = "normal";
    const last = await attempt(checkout(directory, url));
    assert.equal(last.code, 0, last.stderr);
    assertComplete(git, directory);
  });
}

test("a good first attempt is left alone and the process ends with it", linux, async (t) => {
  const { root, git, url } = await setup(t, { mode: "normal" });
  const directory = join(root, "checkout");
  const { mark, closed } = watch(root, 30);
  const first = await attempt(`${checkout(directory, url)}\nsleep 3`, mark);
  assert.equal(first.code, 0, first.stderr);
  assertComplete(git, directory);
  assert.deepEqual(await closed, { code: 0, log: "" });
});

test("a failed first attempt ends the process too", linux, async (t) => {
  const { root, url } = await setup(t, { mode: "broken" });
  const { mark, closed } = watch(root, 30);
  const first = await attempt(`sleep 3\n${checkout(join(root, "checkout"), url)}`, mark);
  assert.notEqual(first.code, 0);
  assert.deepEqual(await closed, { code: 0, log: "" });
});

test("a cancelled attempt ends the process although a child is left", linux, async (t) => {
  const { root } = await setup(t, { mode: "normal" });
  const { mark, closed } = watch(root, 30);
  const started = Date.now();
  await attempt("sleep 20 > /dev/null 2>&1 & sleep 3", mark);
  assert.deepEqual(await closed, { code: 0, log: "" });
  assert.ok(Date.now() - started < 12_000);
});

test("a removed directory ends the process while the attempt still runs", linux, async (t) => {
  const { root } = await setup(t, { mode: "normal" });
  const { mark, closed } = watch(root, 30);
  const running = attempt("sleep 8", mark);
  rmSync(mark, { recursive: true });
  assert.deepEqual(await closed, { code: 0, log: "" });
  await running;
});

test("at most two downloads end, and only marked ones", linux, async (t) => {
  const { root, url } = await setup(t, { mode: "slow", pause: 1200 });
  const { mark, closed } = watch(root, 2);
  // A clone without a filter downloads every file at once.
  const clone = (name) => `git clone -q '${url}' '${join(root, name)}'`;
  const [marked, unmarked] = await Promise.all([
    attempt(`${clone("a")}; ${clone("b")}; ${clone("c")}`, mark),
    attempt(clone("other")),
  ]);
  assert.equal(marked.code, 0, marked.stderr);
  assert.equal(unmarked.code, 0, unmarked.stderr);
  assert.deepEqual(["a", "b", "c", "other"].map((name) => existsSync(join(root, name))), [false, false, true, true]);
  assert.equal((await closed).log.match(/ended download/gu).length, 2);
});

test("the output holds fixed words and numbers, never a secret", linux, async (t) => {
  const { root, url } = await setup(t, { mode: "slow", pause: 2500 });
  const { mark, closed } = watch(root, 17);
  await attempt(checkout(join(root, "checkout"), url), mark);
  const { log } = await closed;
  const lines = log.trimEnd().split("\n");
  assert.equal(lines.length, 2, log);
  for (const line of lines) assert.match(line, linePattern);
  assert.doesNotMatch(log, new RegExp(`${secret}|127\\.0\\.0\\.1|http`, "u"));
});

test("without the tools it needs it does nothing and succeeds", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "limit-attempt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bash = execFileSync("bash", ["-c", "command -v bash"]).toString().trim();
  const child = spawn(bash, [script, root, "1"], { env: { PATH: root } });
  let log = "";
  child.stdout.on("data", (data) => { log += data; });
  child.stderr.on("data", (data) => { log += data; });
  const [code] = await once(child, "close");
  assert.deepEqual({ code, log }, { code: 0, log: "no limit: this system does not offer what it needs\n" });
});
