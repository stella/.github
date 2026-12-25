import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = fileURLToPath(new URL("./check.mjs", import.meta.url));
const PUBLISH = fileURLToPath(new URL("../npm-publish-hardened/publish.sh", import.meta.url));

const withPackage = (manifest, files, run) => {
  const directory = mkdtempSync(join(tmpdir(), "declared-imports-test-"));
  try {
    const all = {
      ...files,
      "package.json": JSON.stringify({ name: "@stll/demo", version: "1.0.0", type: "module", ...manifest }),
    };
    for (const [file, source] of Object.entries(all)) {
      mkdirSync(dirname(join(directory, file)), { recursive: true });
      writeFileSync(join(directory, file), source);
    }
    return run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const check = (manifest, files) =>
  withPackage(manifest, files, (directory) =>
    spawnSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", CHECK, directory], { encoding: "utf8" }));

const REJECTED = {
  "static import": { "index.js": 'import { a } from "@other/pkg/sub";' },
  "bare import": { "index.js": 'import "@other/pkg";' },
  "re-export": { "index.mjs": 'export * from "@other/pkg";' },
  "minified import": { "index.js": 'const x=1;import{a}from"@other/pkg";' },
  "executable": { "bin.js": '#!/usr/bin/env node\nimport a from "@other/pkg";' },
  "declaration": { "index.d.ts": 'import type {\n  A,\n} from "@other/pkg";' },
  "inline declaration type": { "index.d.ts": 'export type A = import("@other/pkg").A;' },
  "TypeScript source": { "index.aot.ts": 'import { a } from "@other/pkg";' },
};
for (const [name, files] of Object.entries(REJECTED)) {
  test(`rejects an undeclared package: ${name}`, () => {
    const result = check({ devDependencies: { "@other/pkg": "1.0.0" } }, files);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /::error::@stll\/demo: .* does not declare @other\/pkg/);
  });
  test(`accepts a declared package: ${name}`, () => {
    const result = check({ dependencies: { "@other/pkg": "1.0.0" } }, files);
    assert.equal(result.status, 0, result.stderr);
  });
}

for (const field of ["peerDependencies", "optionalDependencies"]) {
  test(`accepts a package declared in ${field}`, () => {
    const result = check({ [field]: { "@other/pkg": "1.0.0" } }, REJECTED["static import"]);
    assert.equal(result.status, 0, result.stderr);
  });
}

test("rejects an undeclared package.json import target", () => {
  const result = check({ imports: { "#runtime": { browser: "@other/pkg", default: "./index.js" } } }, { "index.js": "" });
  assert.equal(result.status, 1, result.stderr);
});

test("rejects a module that cannot be parsed", () => {
  const result = check({}, { "index.js": "import {" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a valid ES module/);
});

test("accepts imports that need no declaration", () => {
  const result = check({ dependencies: { "@types/hast": "3.0.0" }, imports: { "#local": "./local.js" } }, {
    "index.js": [
      'import "node:fs"; import "path"; import "./local.js"; import "#local"; import "@stll/demo/sub";',
      'const text = `\nimport x from "in-a-string";\n`;',
      '// import y from "in-a-comment";',
    ].join("\n"),
    "local.js": "",
    "index.d.ts": [
      'import type { Root } from "hast";',
      '/**\n * import z from "in-an-example";\n * {@link import("in-a-link").A}\n */',
      'export declare const label: "not-an-import";',
    ].join("\n"),
  });
  assert.equal(result.status, 0, result.stderr);
});

test("accepts a guarded platform binding and CommonJS syntax", () => {
  const result = check({ type: "commonjs" }, {
    "index.js": 'with ({}) {}\ntry { require("@stll/demo-freebsd-x64"); } catch {}',
    "index.cjs": 'require("@stll/demo-freebsd-x64");',
  });
  assert.equal(result.status, 0, result.stderr);
});

test("checks only what npm would publish", () => {
  const result = check({ files: ["dist"] }, {
    "dist/index.js": "export const a = 1;",
    "scripts/build.js": 'import "@other/pkg";',
  });
  assert.equal(result.status, 0, result.stderr);
});

test("the publisher stops before contacting the registry", () => {
  withPackage({}, { "index.js": 'import "@other/pkg";' }, (directory) => {
    execFileSync("npm", ["pack", "--ignore-scripts"], { cwd: directory, stdio: "ignore" });
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), '#!/bin/sh\n[ "$1" = --version ] && echo 11.13.0 && exit 0\necho "registry contacted" >&2\nexit 9\n', { mode: 0o755 });
    const result = spawnSync("bash", ["-eo", "pipefail", PUBLISH], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TARBALL: join(directory, "stll-demo-1.0.0.tgz"),
        DIST_TAG: "latest",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test",
      },
    });
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /does not declare @other\/pkg/);
    assert.doesNotMatch(result.stderr, /registry contacted/);
  });
});
