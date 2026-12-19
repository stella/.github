import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(new URL("./crates-io-publish.yml", import.meta.url), "utf8");
const rustToolchain = workflow.match(/^      RUSTUP_TOOLCHAIN: (\d+\.\d+\.\d+)$/m)?.[1];
assert.ok(rustToolchain, "publishing workflow declares an exact Rust version");
const publisher = readFileSync(new URL("../tools/publish-crate.sh", import.meta.url), "utf8");

test("the publisher accepts the repository standard as its default Rust toolchain", () => {
  const standard = JSON.parse(readFileSync(new URL("../../repo-standard/toolchain.json", import.meta.url), "utf8"));
  const input = workflow.match(/^      rust-toolchain:\n(?:        [^\n]*\n)*?        default: ([^\n]+)$/m);
  assert.equal(input?.[1], standard.rust);
  assert.equal(rustToolchain, standard.rust);
  assert.match(workflow, /if \[ "\$RUST_TOOLCHAIN" != "\$RUSTUP_TOOLCHAIN" \]; then/);
});

test("crate packaging is isolated from publishing credentials", () => {
  const packageJob = workflow.slice(workflow.indexOf("  package:"), workflow.indexOf("  attest:"));
  const publishJob = workflow.slice(workflow.indexOf("  publish:"));
  assert.doesNotMatch(packageJob, /id-token:\s*write/);
  assert.match(packageJob, /cargo package --locked/);
  assert.doesNotMatch(publishJob, /cargo (?:install|package|publish)/);
  assert.doesNotMatch(publishJob, /bun install|npm install/);
  assert.doesNotMatch(publishJob, /repository: \$\{\{ github\.repository \}\}/);
  assert.match(packageJob, /name: crate-release-\$\{\{ inputs\.crate-name \}\}/);
  assert.match(packageJob, /path: core-crate\/\*\.crate/);
});

test("crate publishing performs one immutable PUT and verifies exact bytes", () => {
  assert.equal((publisher.match(/--request PUT/g) ?? []).length, 1);
  assert.match(publisher, /--data-binary @"\$\{upload\}"/);
  assert.match(publisher, /sha256sum/);
  assert.match(publisher, /exact_archive_is_visible ambiguous/);
  assert.match(publisher, /exact_archive_is_visible published/);
  assert.doesNotMatch(publisher, /--request PUT[\s\S]{0,160}--retry/);
});

test("every crates.io request identifies the publisher", () => {
  assert.match(publisher, /readonly user_agent="[^"]+\([^)]+\)"/);
  const requests = publisher.split(/\bcurl\b/).slice(1);
  assert.ok(requests.length >= 3);
  for (const request of requests) {
    assert.match(request.slice(0, request.indexOf("https://crates.io")), /--user-agent "\$\{user_agent\}"/);
  }
});

test("a failed upload reports the crates.io response before giving up", () => {
  const failure = publisher.slice(publisher.indexOf("\nelse\n"));
  assert.ok(failure.indexOf("report_publish_response") < failure.indexOf("exact_archive_is_visible ambiguous"));
  assert.match(publisher, /--dump-header "\$\{publish_headers\}"/);
  assert.match(publisher, /\$\{body\/\/"\$\{CRATES_IO_TOKEN\}"\/\*\*\*\}/);
});

test("all privileged third-party actions are immutable", () => {
  assert.match(workflow, /rust-lang\/crates-io-auth-action@[0-9a-f]{40}/);
  assert.match(workflow, /actions\/attest@[0-9a-f]{40}/);
  for (const use of workflow.matchAll(/uses:\s*([^\s#]+)/g)) {
    assert.match(use[1], /@[0-9a-f]{40}$/);
  }
});

test("every shared Rust setup selects the exact stable toolchain", () => {
  const root = new URL("../", import.meta.url);
  let count = 0;
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.ya?ml$/.test(file)) continue;
    const source = readFileSync(new URL(file, root), "utf8");
    const setups = source.matchAll(/uses: (?:dtolnay\/rust-toolchain|actions-rust-lang\/setup-rust-toolchain)@[^\n]+\n([\s\S]*?)(?=\n\s*-|$)/g);
    for (const setup of setups) {
      count++;
      assert.equal(setup[1].match(/with:\n\s+toolchain: ([^\n]+)/)?.[1], rustToolchain, file);
    }
  }
  assert.ok(count > 0);
});


test("shared Rust execution contexts force the pin over caller toolchain files", () => {
  const root = new URL("../", import.meta.url);
  const usesRust = (source) => /uses:\s*(?:dtolnay\/rust-toolchain|actions-rust-lang\/setup-rust-toolchain)@|\bcargo\s+|\brustup\s+|\bCARGO_MANIFEST_PATH\b/.test(source);
  let count = 0;
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.ya?ml$/.test(file)) continue;
    const source = readFileSync(new URL(file, root), "utf8");
    const jobs = source.match(/^jobs:\n([\s\S]*)/m);
    const contexts = jobs
      ? jobs[1].matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:|$(?![\s\S]))/gm)
      : source.matchAll(/^    - ([\s\S]*?)(?=^    - |$(?![\s\S]))/gm);
    for (const context of contexts) {
      const body = jobs ? context[2] : context[1];
      if (!usesRust(body)) continue;
      count++;
      const indent = jobs ? "    " : "      ";
      const env = body.match(new RegExp(`^${indent}env:\n((?:${indent}  [^\n]*\n)+)`, "m"));
      assert.ok(env, `${file}: Rust context must declare env`);
      assert.equal(env[1].match(/^\s+RUSTUP_TOOLCHAIN: ([^\n]+)/m)?.[1], rustToolchain, file);
      for (const override of body.matchAll(/RUSTUP_TOOLCHAIN:\s*([^\n]+)/g))
        assert.equal(override[1], rustToolchain, `${file}: Rust pin override`);
    }
  }
  assert.ok(count > 0);
});
