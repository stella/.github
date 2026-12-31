import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";

const actionUrl = new URL("./action.yml", import.meta.url);
const checkoutSha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const stallLimits = [
  { GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60" },
  { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" },
];
const attemptMark = "${{ steps.limit.outputs.mark }}";
const secondMark = "${{ steps.limit-second.outputs.mark }}";
// Inputs of actions/checkout, passed on by every attempt.
const inputs = [
  "repository",
  "ref",
  "token",
  "ssh-key",
  "ssh-known-hosts",
  "ssh-strict",
  "ssh-user",
  "persist-credentials",
  "path",
  "clean",
  "sparse-checkout",
  "sparse-checkout-cone-mode",
  "fetch-depth",
  "fetch-tags",
  "show-progress",
  "lfs",
  "submodules",
  "set-safe-directory",
  "github-server-url",
  "allow-unsafe-pr-checkout",
  "filter",
];

const parse = (source) => JSON.parse(
  execFileSync(
    "ruby",
    ["-rjson", "-ryaml", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))"],
    { encoding: "utf8", input: source },
  ),
);

const assertCheckoutContract = (source) => {
  const action = parse(source);
  assert.deepEqual(Object.keys(action.inputs), [
    ...inputs,
    "first-attempt-timeout-seconds",
    "second-attempt-timeout-seconds",
    "stored-copy",
  ]);

  const [stored, check, limit, first, adopt, discard, endLimit, allowSecond, limitSecond, retry, endSecond, allowLast, last, verify] = action.runs.steps;
  assert.deepEqual([first.env, retry.env, last.env], [
    {
      ...stallLimits[0],
      CHECKOUT_ATTEMPT: attemptMark,
      GIT_ALTERNATE_OBJECT_DIRECTORIES:
        "${{ steps.copy.outputs.objects }}",
    },
    { ...stallLimits[1], CHECKOUT_ATTEMPT: secondMark },
    stallLimits[1],
  ]);
  // A missing copy is fine; a checkout that started from one may not lose it,
  // and one that failed starts again without it.
  assert.equal(stored.id, "stored");
  assert.equal(stored["continue-on-error"], true);
  assert.equal(action.inputs["stored-copy"].default, "false");
  for (const condition of [
    "runner.os == 'Linux'",
    "inputs.stored-copy == 'true'",
    "inputs.repository == github.repository",
    "inputs.filter == 'blob:none'",
    "inputs.sparse-checkout == ''",
  ]) assert.ok(stored.if.includes(condition), condition);
  assert.equal(check.id, "copy");
  assert.equal(check.if, "steps.stored.outputs.cache-matched-key != ''");
  assert.equal(check["continue-on-error"], true);
  assert.match(check.run, /^timeout 20 .* check .*\n.*objects=/u);
  assert.equal(adopt["continue-on-error"], undefined);
  assert.equal(adopt.if, "steps.checkout.outcome == 'success' && steps.copy.outputs.objects != ''");
  assert.equal(discard["continue-on-error"], undefined);
  assert.equal(discard.if, "steps.checkout.outcome == 'failure' && steps.copy.outputs.objects != ''");
  const [, save, remove] = parse(readFileSync(new URL("../partial-clone-store/action.yml", import.meta.url), "utf8")).runs.steps;
  assert.equal(save.with.path, stored.with.path);
  assert.ok(save.with.key.startsWith(stored.with["restore-keys"]));
  assert.equal(remove.env.NEWEST, save.with.key);
  assert.equal(remove.env.PREFIX, stored.with["restore-keys"]);
  assert.equal(limitSecond.id, "limit-second");
  assert.equal(limitSecond.run, limit.run);
  assert.equal(limitSecond.env.LIMIT_SECONDS, "${{ inputs.second-attempt-timeout-seconds }}");
  assert.equal(
    limitSecond.if,
    "steps.allow-second.outcome == 'success' && runner.os == 'Linux' && inputs.second-attempt-timeout-seconds != '0'",
  );
  assert.equal(endSecond.run, endLimit.run);
  assert.equal(endSecond.if, "always() && steps.limit-second.outputs.mark != ''");
  assert.equal(endSecond.env.MARK, secondMark);
  for (const step of [limit, endLimit, limitSecond, endSecond]) assert.equal(step["continue-on-error"], true);
  assert.equal(limit.id, "limit");
  assert.equal(limit.if, "runner.os == 'Linux' && inputs.first-attempt-timeout-seconds != '0'");
  assert.equal(endLimit.if, "always() && steps.limit.outputs.mark != ''");
  for (const step of [first, retry, last]) {
    assert.equal(step.uses, `actions/checkout@${checkoutSha}`);
    for (const input of inputs) {
      assert.equal(step.with[input], `\${{ inputs.${input} }}`);
    }
    assert.deepEqual(Object.keys(step.with).sort(), [...inputs].sort());
  }

  assert.equal(first["continue-on-error"], true);
  // Once the caller's own time is over no step succeeds, so no checkout starts.
  assert.deepEqual([allowSecond, allowLast], [
    ["Allow a second attempt", "allow-second", "checkout"],
    ["Allow a last attempt", "allow-last", "retry"],
  ].map(([name, id, attempt]) => ({
    name,
    id,
    if: `steps.${attempt}.outcome == 'failure'`,
    "continue-on-error": true,
    shell: "bash",
    run: "true",
  })));
  assert.equal(retry.if, "steps.allow-second.outcome == 'success'");
  // Only the last attempt may fail the action.
  assert.equal(retry["continue-on-error"], true);
  assert.equal(last.if, "steps.allow-last.outcome == 'success'");
  assert.equal(last["continue-on-error"], undefined);
  for (const name of ["ref", "commit"]) {
    assert.equal(
      action.outputs[name].value,
      `\${{ steps.last.outputs.${name} || steps.retry.outputs.${name} || steps.checkout.outputs.${name} }}`,
    );
  }
  assert.match(verify.env.LAST_COMMIT, /steps\.last\.outputs\.commit/u);
  assert.match(verify.env.FIRST_COMMIT, /steps\.checkout\.outputs\.commit/u);
  assert.match(verify.env.RETRY_COMMIT, /steps\.retry\.outputs\.commit/u);
  assert.match(
    verify.run,
    /git -c safe\.directory="\$directory" -C "\$directory" rev-parse HEAD/u,
  );
};

test("all three checkout attempts pass the complete pinned partial-clone contract", () => {
  assertCheckoutContract(readFileSync(actionUrl, "utf8"));
});

test("dropping any retry input violates the checkout contract", () => {
  const source = readFileSync(actionUrl, "utf8").replace(
    /(?<=    - name: Retry checkout[\s\S]*?      with:[\s\S]*?)^        repository:.*\n/mu,
    "",
  );
  assert.throws(() => assertCheckoutContract(source), assert.AssertionError);
});

test("reading the commit without trusting the directory violates the checkout contract", () => {
  const source = readFileSync(actionUrl, "utf8").replace(
    'git -c safe.directory="$directory" -C "$directory" rev-parse HEAD',
    'git -C "$directory" rev-parse HEAD',
  );
  assert.throws(() => assertCheckoutContract(source), assert.AssertionError);
});

test("file contents are left out unless a caller sets another filter", () => {
  assert.equal(parse(readFileSync(actionUrl, "utf8")).inputs.filter.default, "blob:none");
});

test("the last attempt carries no mark of a time limit", () => {
  const source = readFileSync(actionUrl, "utf8").replace(
    /(?<=id: last[\s\S]*?)GIT_HTTP_LOW_SPEED_LIMIT: "1" # bytes per second/u,
    `$&\n        CHECKOUT_ATTEMPT: ${attemptMark.replaceAll("$", "$$$$")}`,
  );
  assert.throws(() => assertCheckoutContract(source), assert.AssertionError);
});

test("the time limit leaves a normal checkout room and can be changed", () => {
  const { inputs: declared } = parse(readFileSync(actionUrl, "utf8"));
  assert.equal(declared["first-attempt-timeout-seconds"].default, "120");
  assert.match(declared["first-attempt-timeout-seconds"].description, /"0" switches the limit off/u);
  assert.equal(declared["second-attempt-timeout-seconds"].default, "180");
});

test("a time that is not a number of seconds only warns", () => {
  const limit = parse(readFileSync(actionUrl, "utf8")).runs.steps.find(({ id }) => id === "limit");
  for (const value of ["", "-1", "1.5", "2m", "$(id)"]) {
    const output = execFileSync("bash", ["-c", limit.run], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, LIMIT_SECONDS: value },
    });
    assert.match(output, /^::warning::/u);
  }
});

test("the commit to verify comes from the attempt that succeeded", () => {
  const verify = parse(readFileSync(actionUrl, "utf8")).runs.steps.at(-1);
  const choose = verify.run.slice(0, verify.run.indexOf("# actions/checkout trusts"));
  const chosen = (first, retry) => execFileSync("bash", ["-c", `${choose}\necho "$expected"`], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      FIRST_OUTCOME: first,
      RETRY_OUTCOME: retry,
      FIRST_COMMIT: "one",
      RETRY_COMMIT: "two",
      LAST_COMMIT: "three",
    },
  }).trim();
  assert.equal(chosen("success", "skipped"), "one");
  assert.equal(chosen("failure", "success"), "two");
  assert.equal(chosen("failure", "failure"), "three");
});

test("the trusted directory names the workspace root without a trailing slash", () => {
  const action = parse(readFileSync(actionUrl, "utf8"));
  const verify = action.runs.steps.at(-1);
  assert.match(
    verify.run,
    /directory="\$GITHUB_WORKSPACE\$\{CHECKOUT_PATH:\+\/\$CHECKOUT_PATH\}"/u,
  );
  assert.doesNotMatch(verify.run, /directory="\$GITHUB_WORKSPACE\/\$CHECKOUT_PATH"/u);
});

// Runs git against the handler with an attempt's own variables and a shorter
// wait: the names come from action.yml, so one git does not read leaves the
// request hanging.
const listRemote = async (t, handler, id, signal = t.signal) => {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const declared = Object.entries(parse(readFileSync(actionUrl, "utf8")).runs.steps.find((step) => step.id === id).env)
    .filter(([name]) => name !== "CHECKOUT_ATTEMPT");
  const shortened = declared.map(([name, value]) => [name, value === "60" ? "1" : value]);
  assert.equal(shortened.filter(([, value], index) => value !== declared[index][1]).length, 1);
  return new Promise((resolve) => {
    execFile(
      "git",
      ["ls-remote", `http://127.0.0.1:${server.address().port}/repository`],
      { env: { ...process.env, ...Object.fromEntries(shortened), LC_ALL: "C" }, signal },
      (error, stdout, stderr) => resolve({ error, stderr }),
    );
  });
};

for (const id of ["checkout", "retry", "last"]) {
  test(`the ${id} attempt ends a request the server never answers`, { timeout: 30_000 }, async (t) => {
    const { error, stderr } = await listRemote(t, () => {}, id);
    assert.equal(error?.code, 128);
    assert.match(stderr, /Operation too slow/u);
  });
}

// Far more than a real keepalive sends, and still far below a transfer.
const keepalives = (request, response) => {
  response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
  const timer = setInterval(() => response.write("0005\u0002"), 100);
  response.on("close", () => clearInterval(timer));
};

test("the first attempt ends a request that only receives keepalives", { timeout: 30_000 }, async (t) => {
  const { error, stderr } = await listRemote(t, keepalives, "checkout");
  assert.equal(error?.code, 128);
  assert.match(stderr, /Operation too slow/u);
});

for (const id of ["retry", "last"]) {
  test(`the ${id} attempt waits while keepalives arrive`, { timeout: 30_000 }, async (t) => {
    const { error, stderr } = await listRemote(t, keepalives, id, AbortSignal.timeout(5000));
    assert.equal(error?.code, "ABORT_ERR");
    assert.doesNotMatch(stderr, /Operation too slow/u);
  });
}
