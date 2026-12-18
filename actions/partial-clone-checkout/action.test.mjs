import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";

const actionUrl = new URL("./action.yml", import.meta.url);
const checkoutSha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const stallLimit = {
  GIT_HTTP_LOW_SPEED_LIMIT: "1",
  GIT_HTTP_LOW_SPEED_TIME: "60",
};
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
  assert.deepEqual(Object.keys(action.inputs), inputs);

  const [first, retry, verify] = action.runs.steps;
  for (const step of [first, retry]) {
    assert.equal(step.uses, `actions/checkout@${checkoutSha}`);
    assert.deepEqual(step.env, stallLimit);
    assert.equal(step.with.filter, "blob:none");
    for (const input of inputs) {
      assert.equal(step.with[input], `\${{ inputs.${input} }}`);
    }
    assert.deepEqual(Object.keys(step.with).sort(), [...inputs, "filter"].sort());
  }

  assert.equal(first["continue-on-error"], true);
  assert.equal(retry.if, "steps.checkout.outcome == 'failure'");
  assert.match(verify.env.FIRST_COMMIT, /steps\.checkout\.outputs\.commit/u);
  assert.match(verify.env.RETRY_COMMIT, /steps\.retry\.outputs\.commit/u);
  assert.match(
    verify.run,
    /git -c safe\.directory="\$directory" -C "\$directory" rev-parse HEAD/u,
  );
};

test("both checkout attempts pass the complete pinned partial-clone contract", () => {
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

test("the trusted directory names the workspace root without a trailing slash", () => {
  const action = parse(readFileSync(actionUrl, "utf8"));
  const verify = action.runs.steps.at(-1);
  assert.match(
    verify.run,
    /directory="\$GITHUB_WORKSPACE\$\{CHECKOUT_PATH:\+\/\$CHECKOUT_PATH\}"/u,
  );
  assert.doesNotMatch(verify.run, /directory="\$GITHUB_WORKSPACE\/\$CHECKOUT_PATH"/u);
});

test("git ends a request the server never answers", { timeout: 30_000 }, async (t) => {
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  // The action's own variables with a shorter wait: the names come from
  // action.yml, so one git does not read leaves the request hanging.
  const [first] = parse(readFileSync(actionUrl, "utf8")).runs.steps;
  const declared = Object.entries(first.env);
  const shortened = declared.map(([name, value]) => [name, value === "60" ? "1" : value]);
  assert.equal(shortened.filter(([, value], index) => value !== declared[index][1]).length, 1);
  const { error, stderr } = await new Promise((resolve) => {
    execFile(
      "git",
      ["ls-remote", `http://127.0.0.1:${server.address().port}/repository`],
      {
        env: { ...process.env, ...Object.fromEntries(shortened), LC_ALL: "C" },
        signal: t.signal,
      },
      (error, stdout, stderr) => resolve({ error, stderr }),
    );
  });
  assert.equal(error?.code, 128);
  assert.match(stderr, /Operation too slow/u);
});
