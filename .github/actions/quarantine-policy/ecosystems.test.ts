import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  checkBunTrustedDependencies,
  checkCargoPolicy,
  checkPnpmPolicy,
  checkRepositoryPolicy,
  classifyCargoSource,
  pruneRepositoryExcludes,
  readBunRoots,
  readCargoPackages,
  readPnpmLockedRegistryVersions,
} from "./ecosystems";
import { checkNewCargoReleaseAges, cratesIndexPath } from "./check-lock-age";

const NOW = new Date("2026-08-29T12:00:00.000Z");
const CHECK_ENTRY = join(import.meta.dir, "check.ts");
const pnpmLock = `lockfileVersion: '9.0'\npackages:\n  foo@1.2.3(peer@2.0.0): {}\n  '@scope/bar@2.0.0': {}\n`;
const workspace = `minimumReleaseAge: 7200\nminimumReleaseAgeExclude:\n  - "hotfix@1.0.0" # quarantine-expires: 2026-08-30T12:00:00.000Z\nonlyBuiltDependencies:\n  - foo\n`;
const cargoLock = (
  source = "registry+https://github.com/rust-lang/crates.io-index",
) =>
  `version = 3\n[[package]]\nname = "crate"\nversion = "1.0.0"\nsource = "${source}"\n[[package]]\nname = "local"\nversion = "0.1.0"\n`;
const cargoGitLock = (name: string, source: string) =>
  `[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = "${source}"\n`;
const quarantine = (
  entry = '"crate@1.0.0", # quarantine-expires: 2026-08-30T12:00:00.000Z',
) => `excludes = [\n  ${entry}\n]\n`;

const runBunRootsOutput = (root: string, bunRoots?: string) => {
  const output = join(root, "github-output");
  rmSync(output, { force: true });
  const result = spawnSync("bun", [CHECK_ENTRY, "--bun-roots-output"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      ...(bunRoots === undefined ? {} : { BUN_ROOTS: bunRoots }),
    },
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return readFileSync(output, "utf8");
};

test("CLI writes Bun root outputs, pruning only the quarantine files the repository tracks", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-cli-roots-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "bun.lock"), '{"packages":{}}');
    writeFileSync(join(root, "bunfig.toml"), "[install]\n");
    mkdirSync(join(root, "plugins/vscode"), { recursive: true });
    writeFileSync(join(root, "plugins/vscode/bun.lock"), '{"packages":{}}');
    writeFileSync(join(root, "plugins/vscode/bunfig.toml"), "[install]\n");
    // An untracked quarantine file is not part of the checkout's history.
    writeFileSync(join(root, "pnpm-workspace.yaml"), workspace);
    spawnSync(
      "git",
      [
        "add",
        "bun.lock",
        "bunfig.toml",
        "plugins/vscode/bun.lock",
        "plugins/vscode/bunfig.toml",
      ],
      { cwd: root },
    );

    expect(runBunRootsOutput(root)).toBe(
      "sparse-checkout<<BUN_ROOTS_OUTPUT\n" +
        "bun.lock\nbunfig.toml\npackage.json\n.npmrc\nBUN_ROOTS_OUTPUT\n" +
        "prune-paths<<BUN_ROOTS_OUTPUT\n" +
        "bunfig.toml\nBUN_ROOTS_OUTPUT\n" +
        "allowed-path-regex=^(bunfig\\.toml)$\n",
    );
    expect(runBunRootsOutput(root, ". plugins/vscode")).toBe(
      "sparse-checkout<<BUN_ROOTS_OUTPUT\n" +
        "bun.lock\nbunfig.toml\npackage.json\n.npmrc\n" +
        "plugins/vscode/bun.lock\nplugins/vscode/bunfig.toml\n" +
        "plugins/vscode/package.json\nplugins/vscode/.npmrc\nBUN_ROOTS_OUTPUT\n" +
        "prune-paths<<BUN_ROOTS_OUTPUT\n" +
        "bunfig.toml\nplugins/vscode/bunfig.toml\nBUN_ROOTS_OUTPUT\n" +
        "allowed-path-regex=^(bunfig\\.toml|plugins/vscode/bunfig\\.toml)$\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["Cargo", "Cargo.lock", "version = 3\n", ".cargo/quarantine.toml", quarantine()],
  ["pnpm", "pnpm-lock.yaml", "lockfileVersion: '9.0'\n", "pnpm-workspace.yaml", workspace],
])(
  "CLI accepts a %s-only repository with default Bun roots",
  (_, file, body, quarantineFile, quarantineBody) => {
    const root = mkdtempSync(join(tmpdir(), "quarantine-cli-non-bun-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      writeFileSync(join(root, file), body);
      mkdirSync(join(root, ".cargo"));
      writeFileSync(join(root, quarantineFile), quarantineBody);
      spawnSync("git", ["add", file, quarantineFile], { cwd: root });
      const escaped = quarantineFile.replace(/[.]/gu, "\\.");
      expect(runBunRootsOutput(root)).toBe(
        "sparse-checkout<<BUN_ROOTS_OUTPUT\n\nBUN_ROOTS_OUTPUT\n" +
          `prune-paths<<BUN_ROOTS_OUTPUT\n${quarantineFile}\nBUN_ROOTS_OUTPUT\n` +
          `allowed-path-regex=^(${escaped})$\n`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("Bun requires explicit, current trusted dependencies", () => {
  const lock = '{"packages":{"foo":["foo@1.0.0",""]}}';
  expect(checkBunTrustedDependencies("{}", lock).join("\n")).toContain(
    "must declare",
  );
  expect(
    checkBunTrustedDependencies(
      '{"trustedDependencies":["missing"]}',
      lock,
    ).join("\n"),
  ).toContain("missing package");
  expect(
    checkBunTrustedDependencies('{"trustedDependencies":["foo"]}', lock),
  ).toEqual([]);
});

test("detects unsupported locks and unlocked manifests", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-detect-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, "tools"));
    writeFileSync(join(root, "tools/package.json"), "{}");
    spawnSync("git", ["add", "tools/package.json"], { cwd: root });
    expect(
      checkRepositoryPolicy({ root, eventName: "push", now: NOW }).errors.join(
        "\n",
      ),
    ).toContain("unlocked");
    writeFileSync(join(root, "yarn.lock"), "");
    spawnSync("git", ["add", "yarn.lock"], { cwd: root });
    expect(
      checkRepositoryPolicy({ root, eventName: "push", now: NOW }).errors.join(
        "\n",
      ),
    ).toContain("unsupported lockfiles");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("screens the root manifest independently from declared Bun roots", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-root-manifest-"));
  const validBunfig =
    "[install]\nminimumReleaseAge = 432000\nminimumReleaseAgeExcludes = []\n";
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, "plugins/vscode"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "plugins/vscode/bun.lock"), '{"packages":{}}');
    writeFileSync(join(root, "plugins/vscode/bunfig.toml"), validBunfig);
    writeFileSync(
      join(root, "plugins/vscode/package.json"),
      '{"trustedDependencies":[]}',
    );
    spawnSync("git", ["add", "."], { cwd: root });

    const nestedBunRoot = ["plugins/vscode"];
    expect(
      checkRepositoryPolicy({
        root,
        bunRoots: nestedBunRoot,
        eventName: "push",
        now: NOW,
      }).errors,
    ).toContain("unlocked package manifest cannot be screened");

    writeFileSync(join(root, "bun.lock"), '{"packages":{}}');
    writeFileSync(join(root, "bunfig.toml"), validBunfig);
    writeFileSync(join(root, "package.json"), '{"trustedDependencies":[]}');
    spawnSync("git", ["add", "."], { cwd: root });
    expect(
      checkRepositoryPolicy({
        root,
        bunRoots: [".", ...nestedBunRoot],
        eventName: "push",
        now: NOW,
      }).errors,
    ).toEqual([]);

    rmSync(join(root, "bun.lock"));
    rmSync(join(root, "bunfig.toml"));
    writeFileSync(
      join(root, "package.json"),
      '{"packageManager":"pnpm@10.16.0"}',
    );
    writeFileSync(join(root, "pnpm-lock.yaml"), pnpmLock);
    writeFileSync(join(root, "pnpm-workspace.yaml"), workspace);
    spawnSync("git", ["add", "-A"], { cwd: root });
    expect(
      checkRepositoryPolicy({
        root,
        bunRoots: nestedBunRoot,
        eventName: "push",
        now: NOW,
      }).errors,
    ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reports a dangling repository .npmrc symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-npmrc-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(
      join(root, "bunfig.toml"),
      "[install]\nminimumReleaseAge = 432000\nminimumReleaseAgeExcludes = []\n",
    );
    writeFileSync(join(root, "bun.lock"), '{"packages":{}}');
    writeFileSync(join(root, "package.json"), '{"trustedDependencies":[]}');
    symlinkSync("missing-npmrc", join(root, ".npmrc"));
    spawnSync("git", ["add", "bunfig.toml", "bun.lock", "package.json"], {
      cwd: root,
    });
    expect(
      checkRepositoryPolicy({ root, eventName: "push", now: NOW }).errors.join(
        "\n",
      ),
    ).toContain("does not allow a repository .npmrc");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writes a list whose last entry expired as an empty array", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-prune-"));
  try {
    mkdirSync(join(root, ".cargo"));
    const marker =
      '"old@1.0.0", # quarantine-expires: 2026-08-20T00:00:00.000Z';
    writeFileSync(
      join(root, "bunfig.toml"),
      `[install]\nminimumReleaseAgeExcludes = [\n  ${marker}\n]\n`,
    );
    writeFileSync(
      join(root, ".cargo/quarantine.toml"),
      `# Admitted early.\nexcludes = [\n  ${marker}\n]\n`,
    );
    expect(pruneRepositoryExcludes({ root, now: NOW })).toBe(2);
    expect(readFileSync(join(root, "bunfig.toml"), "utf8")).toBe(
      "[install]\nminimumReleaseAgeExcludes = []\n",
    );
    expect(readFileSync(join(root, ".cargo/quarantine.toml"), "utf8")).toBe(
      "# Admitted early.\nexcludes = []\n",
    );
    expect(pruneRepositoryExcludes({ root, now: NOW })).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prunes expired entries from all ecosystem files", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-prune-"));
  try {
    mkdirSync(join(root, ".cargo"));
    const marker =
      '"old@1.0.0", # quarantine-expires: 2026-08-20T00:00:00.000Z';
    writeFileSync(
      join(root, "bunfig.toml"),
      `[install]\nminimumReleaseAgeExcludes = [\n  ${marker}\n]`,
    );
    writeFileSync(
      join(root, "pnpm-workspace.yaml"),
      `minimumReleaseAgeExclude:\n  - ${marker}\n`,
    );
    writeFileSync(
      join(root, ".cargo/quarantine.toml"),
      `excludes = [\n  ${marker}\n  "prefix-old@1.0.0", # quarantine-expires: 2026-09-01T00:00:00.000Z\n]`,
    );
    expect(pruneRepositoryExcludes({ root, now: NOW })).toBe(3);
    for (const file of [
      "bunfig.toml",
      "pnpm-workspace.yaml",
      ".cargo/quarantine.toml",
    ])
      expect(readFileSync(join(root, file), "utf8")).not.toContain(
        '"old@1.0.0"',
      );
    expect(
      readFileSync(join(root, ".cargo/quarantine.toml"), "utf8"),
    ).toContain("prefix-old@1.0.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validates additional Bun roots and defaults to the repository root", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-roots-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    expect(readBunRoots(root)).toEqual([]);
    writeFileSync(join(root, "bun.lock"), '{"packages":{}}');
    spawnSync("git", ["add", "bun.lock"], { cwd: root });
    mkdirSync(join(root, "plugins/vscode"), { recursive: true });
    writeFileSync(join(root, "plugins/vscode/bun.lock"), '{"packages":{}}');
    expect(readBunRoots(root)).toEqual(["."]);
    expect(readBunRoots(root, "plugins/vscode")).toEqual([
      ".",
      "plugins/vscode",
    ]);
    for (const invalid of ["..", "plugins/../vscode", "/absolute", "missing"]) {
      expect(() => readBunRoots(root, invalid)).toThrow(invalid);
    }
    rmSync(join(root, "bun.lock"));
    expect(() => readBunRoots(root, ". plugins/vscode")).toThrow(
      'invalid Bun root ".": bun.lock does not exist',
    );
    spawnSync("git", ["rm", "--cached", "bun.lock"], { cwd: root });
    writeFileSync(join(root, "bun.lock"), '{"packages":{}}');
    expect(() => readBunRoots(root, ". plugins/vscode")).toThrow(
      'invalid Bun root ".": bun.lock is not tracked',
    );
    expect(readBunRoots(root, "plugins/vscode")).toEqual(["plugins/vscode"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checks and prunes every declared Bun root", () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-multi-bun-"));
  const valid =
    "[install]\nminimumReleaseAge = 432000\nminimumReleaseAgeExcludes = []\n";
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, "plugins/vscode"), { recursive: true });
    for (const bunRoot of [".", "plugins/vscode"]) {
      writeFileSync(join(root, bunRoot, "bun.lock"), '{"packages":{}}');
      writeFileSync(join(root, bunRoot, "bunfig.toml"), valid);
      writeFileSync(
        join(root, bunRoot, "package.json"),
        '{"trustedDependencies":[]}',
      );
    }
    spawnSync("git", ["add", "."], { cwd: root });
    const bunRoots = readBunRoots(root, ". plugins/vscode");
    expect(
      checkRepositoryPolicy({ root, bunRoots, eventName: "push", now: NOW })
        .errors,
    ).toEqual([]);

    writeFileSync(
      join(root, "plugins/vscode/.npmrc"),
      "registry=https://registry.example.com\n",
    );
    expect(
      checkRepositoryPolicy({ root, bunRoots, eventName: "push", now: NOW })
        .errors.join("\n"),
    ).toContain(
      "plugins/vscode/bunfig.toml quarantine policy does not allow a repository plugins/vscode/.npmrc",
    );
    rmSync(join(root, "plugins/vscode/.npmrc"));
    expect(
      checkRepositoryPolicy({ root, bunRoots, eventName: "push", now: NOW })
        .errors,
    ).toEqual([]);

    const nested = join(root, "plugins/vscode/bunfig.toml");
    writeFileSync(
      nested,
      valid.replace(
        "[]",
        '[\n  "old@1.0.0", # quarantine-expires: 2026-08-20T00:00:00.000Z\n]',
      ),
    );
    expect(pruneRepositoryExcludes({ root, bunRoots, now: NOW })).toBe(1);
    expect(readFileSync(join(root, "bunfig.toml"), "utf8")).toBe(valid);
    expect(readFileSync(nested, "utf8")).not.toContain("old@1.0.0");

    rmSync(nested);
    expect(
      checkRepositoryPolicy({
        root,
        bunRoots,
        eventName: "push",
        now: NOW,
      }).errors.join("\n"),
    ).toContain(
      "plugins/vscode/bunfig.toml is required for plugins/vscode/bun.lock",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("pnpm quarantine", () => {
  test("parses v9 keys and strips peer suffixes", () =>
    expect(readPnpmLockedRegistryVersions(pnpmLock)).toEqual([
      { name: "@scope/bar", version: "2.0.0" },
      { name: "foo", version: "1.2.3" },
    ]));
  test("accepts valid policy and rejects unsafe build configuration", () => {
    const input = {
      workspace,
      lockfile: pnpmLock,
      packageJson: '{"packageManager":"pnpm@10.16.0"}',
      now: NOW,
    };
    expect(checkPnpmPolicy(input).errors).toEqual([]);
    expect(
      checkPnpmPolicy({
        ...input,
        workspace: workspace + "dangerouslyAllowAllBuilds: true\n",
      }).errors.join("\n"),
    ).toContain("dangerouslyAllowAllBuilds");
    expect(
      checkPnpmPolicy({
        ...input,
        packageJson: '{"packageManager":"pnpm@10.15.0"}',
      }).errors.join("\n"),
    ).toContain("10.16.0");
  });
  test("warns for expired exceptions on push and schedule", () => {
    const expiredWorkspace = workspace.replace(
      "2026-08-30T12:00:00.000Z",
      "2026-08-20T12:00:00.000Z",
    );
    for (const eventName of ["push", "schedule"]) {
      const result = checkPnpmPolicy({
        workspace: expiredWorkspace,
        lockfile: pnpmLock,
        packageJson: '{"packageManager":"pnpm@10.16.0"}',
        eventName,
        now: NOW,
      });
      expect(result.errors).toEqual([]);
      expect(result.warnings.join("\n")).toContain("expired");
    }
  });
  test("requires every exclusion shape to be an annotated double-quoted line", () => {
    const input = {
      workspace,
      lockfile: pnpmLock,
      packageJson: '{"packageManager":"pnpm@10.16.0"}',
      now: NOW,
    };
    for (const declaration of [
      "minimumReleaseAgeExclude:\n  - hotfix@1.0.0\n",
      'minimumReleaseAgeExclude: ["hotfix@1.0.0"]\n',
      "minimumReleaseAgeExclude:\n  - 42\n",
    ]) {
      expect(
        checkPnpmPolicy({
          ...input,
          workspace: `minimumReleaseAge: 7200\n${declaration}`,
        }).errors.join("\n"),
      ).toContain("must declare one annotated package per line");
    }
  });
  test("fails closed for non-registry package resolutions unless exactly excluded", () => {
    for (const resolution of [
      "https://codeload.github.com/example/pkg/tar.gz/abc",
      "git+https://github.com/example/pkg.git#abc",
    ]) {
      const lockfile = `lockfileVersion: '9.0'\npackages:\n  'foo@${resolution}': {}\n`;
      expect(() => readPnpmLockedRegistryVersions(lockfile)).toThrow(
        "non-registry",
      );
      expect(
        readPnpmLockedRegistryVersions(lockfile, [`foo@${resolution}`]),
      ).toEqual([]);
    }
  });
});

describe("Cargo quarantine", () => {
  test("allows crates.io and path members but rejects git and alternate registries", () => {
    const input = {
      quarantine: quarantine(),
      config: '[registry]\nglobal-min-publish-age = "5 days"',
      lockfiles: new Map([["Cargo.lock", cargoLock()]]),
      now: NOW,
    };
    expect(checkCargoPolicy(input).errors).toEqual([]);
    for (const source of [
      "git+https://example.com/repo",
      "registry+https://example.com/index",
    ]) {
      expect(
        checkCargoPolicy({
          ...input,
          quarantine: "excludes = []",
          lockfiles: new Map([["Cargo.lock", cargoLock(source)]]),
        }).errors.join("\n"),
      ).toContain("unsupported source");
    }
    expect(
      readCargoPackages(cargoLock()).find((p) => p.name === "local")?.source,
    ).toBeUndefined();
  });
  test("requires Cargo's native publish-age window to match the policy", () => {
    const errors = (config: string) =>
      checkCargoPolicy({
        quarantine: quarantine(),
        config,
        lockfiles: new Map([["Cargo.lock", cargoLock()]]),
        now: NOW,
      }).errors.join("\n");
    for (const config of [
      '[registry]\nglobal-min-publish-age = "5 days"',
      '[registry]\nglobal-min-publish-age = "120 hours"',
      '[registry]\nglobal-min-publish-age = "5 days"\n[registries.crates-io]\nprotocol = "sparse"\nmin-publish-age = "5 days"\n[resolver]\nincompatible-publish-age = "deny"',
    ])
      expect(errors(config)).toBe("");
    for (const config of [
      "",
      '[registry]\nglobal-min-publish-age = "1 day"',
      '[registry]\nglobal-min-publish-age = "0"',
      "[registry]\nglobal-min-publish-age = 432000",
    ])
      expect(errors(config)).toContain(
        'must set [registry] global-min-publish-age = "5 days"',
      );
    expect(
      errors(
        '[registry]\nglobal-min-publish-age = "5 days"\n[registries.crates-io]\nmin-publish-age = "0"',
      ),
    ).toContain(
      '[registries.crates-io] min-publish-age must be unset or "5 days"',
    );
    expect(
      errors(
        '[registry]\nglobal-min-publish-age = "5 days"\n[resolver]\nincompatible-publish-age = "allow"',
      ),
    ).toContain('incompatible-publish-age must be unset or "deny"');
  });
  test("classifies pinned first-party git sources", () => {
    const commit = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    expect(
      classifyCargoSource(
        "stella-stdnum",
        `git+https://github.com/stella/stdnum?tag=v2.1.3#${commit}`,
      ),
    ).toEqual({ kind: "first-party-git", repository: "stdnum", commit });
    expect(
      classifyCargoSource(
        "stella_internal",
        `git+https://github.com/stella/internal?rev=${commit}#${commit}`,
      ),
    ).toEqual({ kind: "first-party-git", repository: "internal", commit });
  });
  test("rejects non-canonical or unpinned first-party git sources", () => {
    const commit = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    const secureShellSource =
      "git+ssh://git" + `@github.com/stella/x#${commit}`;
    for (const [name, source] of [
      ["stella-x", `git+https://github.com/other/x#${commit}`],
      ["stella-x", secureShellSource],
      ["stella-x", `git+http://github.com/stella/x#${commit}`],
      ["stella-x", `git+https://github.com/stella/x/y#${commit}`],
      ["stella-x", "git+https://github.com/stella/x#50798ef8f962"],
      ["stella-x", "git+https://github.com/stella/x"],
      ["stella-x", `git+https://github.com/stella/x#${commit.toUpperCase()}`],
      ["stella-x", `git+https://github.com/stella/..#${commit}`],
      ["serde", `git+https://github.com/stella/serde#${commit}`],
    ] as const) {
      expect(classifyCargoSource(name, source)).toEqual({
        kind: "unsupported",
        source,
      });
    }
  });
  test("never classifies random non-stella owners as first-party git", () => {
    const commit = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    let state = 0x50798ef8;
    for (let iteration = 0; iteration < 100; iteration++) {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      const owner = `owner-${state.toString(36)}`;
      expect(
        classifyCargoSource(
          "stella-random",
          `git+https://github.com/${owner}/repo#${commit}`,
        ).kind,
      ).not.toBe("first-party-git");
    }
  });
  test("accepts pinned first-party git crates without quarantine entries", () => {
    const commit = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    const lockfile = [
      cargoGitLock(
        "stella-stdnum",
        `git+https://github.com/stella/stdnum?tag=v2.1.3#${commit}`,
      ),
      cargoGitLock(
        "stella_internal",
        `git+https://github.com/stella/internal?rev=${commit}#${commit}`,
      ),
    ].join("\n");
    expect(
      checkCargoPolicy({
        quarantine: "excludes = []",
        config: '[registry]\nglobal-min-publish-age = "5 days"',
        lockfiles: new Map([["Cargo.lock", lockfile]]),
        now: NOW,
      }).errors,
    ).toEqual([]);
  });
  test("accepts an admitted git commit once its release is five days old", () => {
    const commit = "073867bc060e92b60db8003161f83003710ba6e4";
    const errors = (source: string, now: string, excludes = "excludes = []") =>
      checkCargoPolicy({
        quarantine: excludes,
        config: '[registry]\nglobal-min-publish-age = "5 days"',
        lockfiles: new Map([["Cargo.lock", cargoGitLock("reader-core", source)]]),
        now: new Date(now),
      }).errors.join("\n");
    const admitted = `git+https://github.com/anomalyco/darkline?rev=${commit}#${commit}`;
    const old = "2026-12-30T03:27:17.000Z";
    expect(errors(admitted, old)).toBe("");
    expect(errors(admitted, "2026-12-30T03:27:16.999Z")).toContain(
      "released less than five days ago",
    );
    expect(
      errors(
        admitted,
        "2026-12-26T00:00:00.000Z",
        `excludes = [\n  "reader-core@1.0.0", # quarantine-expires: ${old}\n]`,
      ),
    ).toBe("");
    const other = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    for (const source of [
      `git+https://github.com/anomalyco/darkline?rev=${other}#${other}`,
      `git+https://github.com/anomalyco/darkline?rev=${commit}#${other}`,
      `git+https://github.com/anomalyco/darkline?tag=v1.5.16#${commit}`,
      `git+https://github.com/anomalyco/darkline?branch=main#${commit}`,
      `git+https://github.com/anomalyco/darkline#${commit}`,
      `git+https://github.com/anomalyco/darkline-x?rev=${commit}#${commit}`,
      `git+https://github.com/other/darkline?rev=${commit}#${commit}`,
      `git+http://github.com/anomalyco/darkline?rev=${commit}#${commit}`,
    ])
      expect(errors(source, "2027-06-01T00:00:00.000Z")).toContain(
        "unsupported source",
      );
  });
  test("does not release-age screen pinned first-party git crates", async () => {
    const commit = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    const result = await checkNewCargoReleaseAges({
      lockfiles: new Map([
        [
          "Cargo.lock",
          cargoGitLock(
            "stella-stdnum",
            `git+https://github.com/stella/stdnum?tag=v2.1.3#${commit}`,
          ),
        ],
      ]),
      loadApi: async () => {
        throw new Error("unexpected crates.io API lookup");
      },
      loadIndex: async () => {
        throw new Error("unexpected crates.io index lookup");
      },
      now: NOW,
    });
    expect(result).toEqual({ checked: 0, errors: [] });
  });
  test("only crates.io base packages exempt matching head packages", async () => {
    const commit = "50798ef8f962f41e2cba1539e85b8f41605a7e71";
    const registryPackage = cargoGitLock(
      "stella-x",
      "registry+https://github.com/rust-lang/crates.io-index",
    );
    const basePackages = [
      cargoGitLock(
        "stella-x",
        `git+https://github.com/stella/x?tag=v1.0.0#${commit}`,
      ),
      '[[package]]\nname = "stella-x"\nversion = "1.0.0"\n',
      registryPackage,
    ];
    const expectedChecks = [1, 1, 0];

    for (const [index, basePackage] of basePackages.entries()) {
      let indexLookups = 0;
      const result = await checkNewCargoReleaseAges({
        lockfiles: new Map([["Cargo.lock", registryPackage]]),
        baseLockfiles: new Map([["Cargo.lock", basePackage]]),
        baseQuarantine: "excludes = []",
        loadApi: async () => {
          throw new Error("unexpected crates.io API lookup");
        },
        loadIndex: async () => {
          indexLookups++;
          return JSON.stringify({
            vers: "1.0.0",
            pubtime: "2026-08-20T12:00:00.000Z",
          });
        },
        now: NOW,
      });
      expect(result).toEqual({ checked: expectedChecks[index], errors: [] });
      expect(indexLookups).toBe(expectedChecks[index]);
    }
  });
  test("warns for expired exceptions on push and schedule", () => {
    const input = {
      quarantine: quarantine(
        '"crate@1.0.0", # quarantine-expires: 2026-08-20T12:00:00.000Z',
      ),
      config: '[registry]\nglobal-min-publish-age = "5 days"',
      lockfiles: new Map([["Cargo.lock", cargoLock()]]),
      now: NOW,
    };
    for (const eventName of ["push", "schedule"]) {
      const result = checkCargoPolicy({ ...input, eventName });
      expect(result.errors).toEqual([]);
      expect(result.warnings.join("\n")).toContain("expired");
    }
  });
  test("rejects stale excludes and caps new expiry while warning on inherited expiry", () => {
    const input = {
      quarantine: quarantine(
        '"missing@1.0.0", # quarantine-expires: 2026-09-10T12:00:00.000Z',
      ),
      config: '[registry]\nglobal-min-publish-age = "5 days"',
      lockfiles: new Map([["Cargo.lock", cargoLock()]]),
      now: NOW,
    };
    expect(checkCargoPolicy(input).errors.join("\n")).toContain(
      "stale exclude",
    );
    expect(checkCargoPolicy(input).errors.join("\n")).toContain("more than");
    expect(
      checkCargoPolicy({
        ...input,
        eventName: "pull_request",
        baseQuarantine: input.quarantine,
      }).warnings.join("\n"),
    ).toContain("more than");
  });
  test("requires every exclusion shape to be an annotated double-quoted line", () => {
    const input = {
      config: '[registry]\nglobal-min-publish-age = "5 days"',
      lockfiles: new Map([["Cargo.lock", cargoLock()]]),
      now: NOW,
    };
    for (const value of [
      "excludes = ['crate@1.0.0']",
      'excludes = ["crate@1.0.0"]',
      "excludes = [42]",
    ]) {
      expect(
        checkCargoPolicy({ ...input, quarantine: value }).errors.join("\n"),
      ).toContain("must declare one annotated package per line");
    }
  });
  test("computes sparse index paths", () =>
    expect(["a", "ab", "abc", "serde"].map(cratesIndexPath)).toEqual([
      "1/a",
      "2/ab",
      "3/a/abc",
      "se/rd/serde",
    ]));
  test("uses pubtime, API fallback, fails closed, and enforces age", async () => {
    const lockfiles = new Map([["Cargo.lock", cargoLock()]]);
    const old = await checkNewCargoReleaseAges({
      lockfiles,
      now: NOW,
      loadIndex: async () =>
        '{"vers":"1.0.0","pubtime":"2026-08-20T12:00:00Z"}',
      loadApi: async () => {
        throw new Error("unused");
      },
    });
    expect(old.errors).toEqual([]);
    const young = await checkNewCargoReleaseAges({
      lockfiles,
      now: NOW,
      loadIndex: async () => '{"vers":"1.0.0"}',
      loadApi: async () => ({
        version: { created_at: "2026-08-28T12:00:00Z" },
      }),
    });
    expect(young.errors.join("\n")).toContain("younger than");
    const absent = await checkNewCargoReleaseAges({
      lockfiles,
      now: NOW,
      loadIndex: async () => '{"vers":"1.0.0"}',
      loadApi: async () => ({ version: {} }),
    });
    expect(absent.errors.join("\n")).toContain("no publication time");
    expect(
      (
        await checkNewCargoReleaseAges({
          lockfiles,
          excludes: ["crate@1.0.0"],
          now: NOW,
          loadIndex: async () => {
            throw new Error("unused");
          },
          loadApi: async () => ({}),
        })
      ).checked,
    ).toBe(0);
  });

  test("trusts Cargo bases only for change events with a valid policy", async () => {
    const lockfiles = new Map([["Cargo.lock", cargoLock()]]);
    const common = {
      baseLockfiles: lockfiles,
      baseQuarantine: "excludes = []\n",
      lockfiles,
      loadApi: async () => {
        throw new Error("unused");
      },
      loadIndex: async () =>
        '{"vers":"1.0.0","pubtime":"2026-08-20T12:00:00Z"}',
      now: NOW,
    };
    expect(await checkNewCargoReleaseAges(common)).toEqual({
      checked: 0,
      errors: [],
    });
    expect(
      await checkNewCargoReleaseAges({ ...common, eventName: "push" }),
    ).toEqual({ checked: 1, errors: [] });
    expect(
      await checkNewCargoReleaseAges({
        ...common,
        baseQuarantine: "not valid toml = [",
      }),
    ).toEqual({ checked: 1, errors: [] });
  });

  test("rechecks a Cargo version when its base exception is removed", async () => {
    const lockfiles = new Map([["Cargo.lock", cargoLock()]]);
    const result = await checkNewCargoReleaseAges({
      baseLockfiles: lockfiles,
      baseQuarantine: 'excludes = ["crate@1.0.0"]\n',
      excludes: [],
      lockfiles,
      loadApi: async () => {
        throw new Error("unused");
      },
      loadIndex: async () =>
        '{"vers":"1.0.0","pubtime":"2026-08-28T12:00:00Z"}',
      now: NOW,
    });
    expect(result.checked).toBe(1);
    expect(result.errors.join("\n")).toContain("younger than");
  });

  test("bounds Cargo index concurrency and fetches each crate index once", async () => {
    const packages = Array.from(
      { length: 12 },
      (_, index) => `[[package]]
name = "crate-${index}"
version = "1.0.0"
source = "sparse+https://index.crates.io/"
[[package]]
name = "crate-${index}"
version = "2.0.0"
source = "sparse+https://index.crates.io/"`,
    ).join("\n");
    let active = 0;
    let maximum = 0;
    const fetched: string[] = [];
    const result = await checkNewCargoReleaseAges({
      lockfiles: new Map([["Cargo.lock", packages]]),
      loadApi: async () => {
        throw new Error("unused");
      },
      loadIndex: async (name) => {
        fetched.push(name);
        active++;
        maximum = Math.max(maximum, active);
        await Bun.sleep(1);
        active--;
        return ["1.0.0", "2.0.0"]
          .map((version) =>
            JSON.stringify({
              pubtime: "2026-08-20T12:00:00Z",
              vers: version,
            }),
          )
          .join("\n");
      },
      now: NOW,
    });
    expect(result.errors).toEqual([]);
    expect(maximum).toBeLessThanOrEqual(8);
    expect(fetched).toHaveLength(12);
    expect(new Set(fetched).size).toBe(12);
  });

  test("serializes concurrent Cargo API fallbacks one second apart", async () => {
    const packages = ["first", "second", "third"]
      .map(
        (name) => `[[package]]
name = "${name}"
version = "1.0.0"
source = "sparse+https://index.crates.io/"`,
      )
      .join("\n");
    let clock = 0;
    const starts: number[] = [];
    const result = await checkNewCargoReleaseAges({
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
      lockfiles: new Map([["Cargo.lock", packages]]),
      loadApi: async () => {
        starts.push(clock);
        return { version: { created_at: "2026-08-20T12:00:00Z" } };
      },
      loadIndex: async () => '{"vers":"1.0.0"}',
      now: NOW,
    });
    expect(result.errors).toEqual([]);
    expect(starts).toEqual([0, 1000, 2000]);
  });

  test("skips blank Cargo index lines and names malformed index errors", async () => {
    const lockfiles = new Map([["Cargo.lock", cargoLock()]]);
    const blank = await checkNewCargoReleaseAges({
      lockfiles,
      loadApi: async () => {
        throw new Error("unused");
      },
      loadIndex: async () =>
        '\n{"vers":"1.0.0","pubtime":"2026-08-20T12:00:00Z"}\n\n',
      now: NOW,
    });
    expect(blank.errors).toEqual([]);
    const malformed = await checkNewCargoReleaseAges({
      lockfiles,
      loadApi: async () => {
        throw new Error("unused");
      },
      loadIndex: async () => "not json",
      now: NOW,
    });
    expect(malformed.errors.join("\n")).toContain(
      "crate: crates.io lookup failed: malformed crates.io index entry for crate",
    );
  });
});
