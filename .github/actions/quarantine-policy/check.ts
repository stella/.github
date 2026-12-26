import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readNewLockedRegistryVersions } from "./lockfile";
import {
  checkRepositoryPolicy,
  pruneRepositoryExcludes,
  readBunRoots,
  trackedQuarantineFiles,
} from "./ecosystems";

export const isChangeEvent = (eventName: string): boolean =>
  eventName === "pull_request" || eventName === "merge_group";

export const warningAnnotation = (message: string): string =>
  `::warning::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;

const BUNFIG = "bunfig.toml";
export const REQUIRED_RELEASE_AGE_SECONDS = 5 * 24 * 60 * 60;
export const NPM_REGISTRY = "https://registry.npmjs.org";
const EXPIRY_MARKER = "quarantine-expires:";
const EXCLUDED_SINCE_MARKER = "quarantine-excluded-since:";
export const EXACT_UTC_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SHARED_WORKFLOW_PREFIX = "stella/.github/.github/workflows/";
const REGISTRY_VERSION =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const DAILY_CRON = /^(?:[0-9]|[1-5][0-9]) (?:[0-9]|1[0-9]|2[0-3]) \* \* \*$/u;

type BlockRange = { end: number; start: number };

const fail = (message: string): never => {
  throw new Error(message);
};

export const pathEntryExists = (entryPath: string): boolean =>
  lstatSync(entryPath, { throwIfNoEntry: false }) !== undefined;

const findExcludeBlock = (bunfig: string): BlockRange | undefined => {
  const declaration = /^[\t ]*minimumReleaseAgeExcludes[\t ]*=/mu.exec(bunfig);
  if (declaration === null) {
    return undefined;
  }

  const arrayStart = bunfig.indexOf("[", declaration.index);
  if (arrayStart === -1) {
    return undefined;
  }

  let state: "basic" | "comment" | "literal" | "plain" = "plain";
  let escaped = false;
  for (let index = arrayStart; index < bunfig.length; index++) {
    const character = bunfig[index];
    if (state === "comment") {
      if (character === "\n") state = "plain";
      continue;
    }
    if (state === "basic") {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') state = "plain";
      continue;
    }
    if (state === "literal") {
      if (character === "'") state = "plain";
      continue;
    }
    if (character === "#") state = "comment";
    else if (character === '"') state = "basic";
    else if (character === "'") state = "literal";
    else if (character === "]") {
      return { end: index, start: declaration.index };
    }
  }
  return undefined;
};

export const exactTimestamp = (value: string): boolean => {
  const timestamp = Date.parse(value);
  return (
    EXACT_UTC_TIMESTAMP.test(value) &&
    !Number.isNaN(timestamp) &&
    new Date(timestamp).toISOString() === value
  );
};

type Entry = {
  annotation: "excluded-since" | "expires";
  name: string;
  timestamp: string;
};

const parseEntry = (line: string): Entry | undefined => {
  const match =
    /^\s*"(?<name>[^"]+)"\s*,?\s*#\s*(?<marker>quarantine-expires:|quarantine-excluded-since:)\s*(?<timestamp>\S+)\s*$/u.exec(
      line,
    );
  if (match?.groups === undefined) return undefined;
  return {
    annotation:
      match.groups.marker === EXPIRY_MARKER ? "expires" : "excluded-since",
    name: match.groups.name,
    timestamp: match.groups.timestamp,
  };
};

export const readParsedExcludes = (bunfig: string): string[] => {
  const parsed = Bun.TOML.parse(bunfig);
  if (
    !("install" in parsed) ||
    typeof parsed.install !== "object" ||
    parsed.install === null
  ) {
    fail(`${BUNFIG} must contain an [install] table`);
  }
  const install = parsed.install;
  if (
    ("registry" in install && install.registry !== NPM_REGISTRY) ||
    ("scopes" in install &&
      (typeof install.scopes !== "object" ||
        install.scopes === null ||
        Object.keys(install.scopes).length > 0))
  ) {
    fail(`${BUNFIG} quarantine policy requires the canonical npm registry`);
  }
  if (
    !("minimumReleaseAge" in install) ||
    install.minimumReleaseAge !== REQUIRED_RELEASE_AGE_SECONDS
  ) {
    fail(
      `${BUNFIG} must set minimumReleaseAge = ${REQUIRED_RELEASE_AGE_SECONDS}`,
    );
  }
  if (
    !("minimumReleaseAgeExcludes" in install) ||
    !Array.isArray(install.minimumReleaseAgeExcludes)
  ) {
    fail(`${BUNFIG} must declare minimumReleaseAgeExcludes as an array`);
  }
  const names = install.minimumReleaseAgeExcludes.flatMap((value) =>
    typeof value === "string" ? [value] : [],
  );
  if (names.length !== install.minimumReleaseAgeExcludes.length) {
    fail(`${BUNFIG} minimumReleaseAgeExcludes must contain only package names`);
  }
  return names;
};

const readRegistryFirstPartyPackages = (lockfile: string): Set<string> =>
  new Set(
    [
      ...lockfile.matchAll(
        /"[^"\n]+":\s*\["(?<name>@stll\/[^"@]+)@(?<source>[^"]+)"/gu,
      ),
    ].flatMap((match) => {
      const name = match.groups?.name;
      const source = match.groups?.source;
      if (
        name === undefined ||
        source === undefined ||
        !REGISTRY_VERSION.test(source)
      ) {
        return [];
      }
      return [name];
    }),
  );

export type CheckResult = {
  errors: string[];
  warnings: string[];
};

export const checkQuarantinePolicy = ({
  bunfig,
  baseBunfig,
  baseLockfile,
  baseNpmrcPresent = false,
  eventName = "push",
  lockfile,
  npmrcPresent = false,
  npmrcPath = ".npmrc",
  now,
  bunfigPath = BUNFIG,
}: {
  bunfig: string;
  baseBunfig?: string;
  baseLockfile?: string;
  baseNpmrcPresent?: boolean;
  eventName?: string;
  lockfile: string;
  npmrcPresent?: boolean;
  npmrcPath?: string;
  now: Date;
  bunfigPath?: string;
}): CheckResult => {
  const errors: string[] = [];
  const warnings: string[] = [];
  let excludes: string[];
  try {
    excludes = readParsedExcludes(bunfig);
  } catch (error) {
    return {
      errors: [
        (error instanceof Error ? error.message : String(error)).replaceAll(
          BUNFIG,
          bunfigPath,
        ),
      ],
      warnings,
    };
  }
  if (npmrcPresent) {
    errors.push(
      `${bunfigPath} quarantine policy does not allow a repository ${npmrcPath}`,
    );
  }

  const range = findExcludeBlock(bunfig);
  if (range === undefined) {
    return {
      errors: [
        `${bunfigPath} has an unterminated minimumReleaseAgeExcludes array`,
      ],
      warnings,
    };
  }

  const entries = bunfig
    .slice(range.start, range.end)
    .split("\n")
    .flatMap((line) => {
      if (!/^\s*"/u.test(line)) return [];
      const entry = parseEntry(line);
      if (entry === undefined) {
        errors.push(
          `${bunfigPath} has an unannotated or malformed quarantine exclude: ${line.trim()}`,
        );
        return [];
      }
      return [entry];
    });

  const declared = entries.map(({ name }) => name);
  if (
    new Set(declared).size !== declared.length ||
    new Set(excludes).size !== excludes.length
  ) {
    errors.push(
      `${bunfigPath} minimumReleaseAgeExcludes must not contain duplicates`,
    );
  }
  const parsedSet = new Set(excludes);
  const declaredSet = new Set(declared);
  const unrecognized = excludes.filter((name) => !declaredSet.has(name));
  const phantom = declared.filter((name) => !parsedSet.has(name));
  if (unrecognized.length > 0 || phantom.length > 0) {
    errors.push(`${bunfigPath} must declare one annotated package per line`);
  }

  // Only a complete trusted base can establish that an expired exception is inherited.
  const inherited =
    isChangeEvent(eventName) &&
    baseBunfig === bunfig &&
    baseLockfile !== undefined &&
    !baseNpmrcPresent &&
    !npmrcPresent;
  const changedVersions = inherited
    ? readNewLockedRegistryVersions({ baseLockfile, lockfile })
    : [];
  const temporalIssue = (entry: Entry, message: string) => {
    const dependencyChanged = changedVersions.some(
      ({ name, version }) =>
        entry.name === name || entry.name === `${name}@${version}`,
    );
    (inherited && !dependencyChanged ? warnings : errors).push(message);
  };
  const nowMs = now.getTime();
  for (const entry of entries) {
    if (!exactTimestamp(entry.timestamp)) {
      errors.push(
        `${bunfigPath} quarantine exclude "${entry.name}" has an invalid UTC timestamp: ${entry.timestamp}`,
      );
      continue;
    }
    const timestampMs = Date.parse(entry.timestamp);
    if (entry.name.startsWith("@stll/")) {
      if (entry.annotation !== "excluded-since") {
        errors.push(
          `${bunfigPath} first-party quarantine exclude "${entry.name}" must use ${EXCLUDED_SINCE_MARKER}`,
        );
      } else if (timestampMs > nowMs) {
        temporalIssue(
          entry,
          `${bunfigPath} first-party quarantine exclude "${entry.name}" has a future exclusion date`,
        );
      }
      continue;
    }
    if (entry.annotation !== "expires") {
      errors.push(
        `${bunfigPath} third-party quarantine exclude "${entry.name}" must use ${EXPIRY_MARKER}`,
      );
      continue;
    }
    if (nowMs >= timestampMs) {
      warnings.push(
        `${bunfigPath} temporary quarantine exclude "${entry.name}" expired at ${entry.timestamp} and is still present`,
      );
    } else if (timestampMs > nowMs + REQUIRED_RELEASE_AGE_SECONDS * 1000) {
      temporalIssue(
        entry,
        `${bunfigPath} temporary quarantine exclude "${entry.name}" expires more than ${REQUIRED_RELEASE_AGE_SECONDS} seconds after the policy clock`,
      );
    }
  }

  const missing = [...readRegistryFirstPartyPackages(lockfile)]
    .filter((name) => !parsedSet.has(name))
    .sort();
  if (missing.length > 0) {
    errors.push(
      `${bunfigPath} is missing registry-backed first-party quarantine excludes: ${missing.join(", ")}`,
    );
  }

  return { errors, warnings };
};

/** Writes an emptied TOML list as `[]`, the form the callers' formatter keeps. */
export const collapseEmptyList = (source: string, key: string): string =>
  source.replace(
    new RegExp(`^([ \\t]*${key}[ \\t]*=[ \\t]*)\\[\\s*\\]`, "mu"),
    "$1[]",
  );

export const pruneExpiredExcludes = ({
  bunfig,
  now,
}: {
  bunfig: string;
  now: Date;
}): { bunfig: string; pruned: string[] } => {
  const range = findExcludeBlock(bunfig);
  if (range === undefined) return { bunfig, pruned: [] };
  const pruned: string[] = [];
  const block = bunfig
    .slice(range.start, range.end)
    .split("\n")
    .filter((line) => {
      const entry = parseEntry(line);
      if (
        entry === undefined ||
        entry.annotation !== "expires" ||
        !exactTimestamp(entry.timestamp) ||
        now.getTime() < Date.parse(entry.timestamp)
      ) {
        return true;
      }
      pruned.push(entry.name);
      return false;
    })
    .join("\n");
  return {
    bunfig: collapseEmptyList(
      bunfig.slice(0, range.start) + block + bunfig.slice(range.end),
      "minimumReleaseAgeExcludes",
    ),
    pruned,
  };
};

export const validateCallerWorkflowRefs = ({
  expectedRef,
  expectedRepository,
  policyWorkflow,
  pruneWorkflow,
}: {
  expectedRef: string;
  expectedRepository: string;
  policyWorkflow: string;
  pruneWorkflow?: string;
}): string[] => {
  if (!/^[0-9a-f]{40}$/u.test(expectedRef)) {
    return ["the shared quarantine policy ref must be a full commit SHA"];
  }
  if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/u.test(expectedRepository)) {
    return ["the quarantine caller repository must be an explicit repository"];
  }
  const owner = expectedRepository.split("/")[0];
  if (owner === "stella" && pruneWorkflow === undefined) {
    return [
      ".github/workflows/quarantine-prune.yml is required for stella repositories",
    ];
  }
  const expected: [string, string, readonly string[]][] = [
    ["quarantine-policy.yml", policyWorkflow, ["merge_group", "pull_request"]],
  ];
  if (pruneWorkflow !== undefined) {
    expected.push(["quarantine-prune.yml", pruneWorkflow, ["schedule"]]);
  }
  return expected.flatMap(([name, workflow, expectedTriggers]) => {
    const target = `${SHARED_WORKFLOW_PREFIX}${name}@${expectedRef}`;
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(workflow);
    } catch {
      return [`.github/workflows/${name} must be valid YAML`];
    }
    if (typeof parsed !== "object" || parsed === null) {
      return [`.github/workflows/${name} must be a YAML mapping`];
    }
    const workflowKeys = Object.keys(parsed).sort();
    if (workflowKeys.join(",") !== "jobs,name,on,permissions") {
      return [
        `.github/workflows/${name} must contain only name, triggers, permissions, and jobs`,
      ];
    }
    if (
      !("on" in parsed) ||
      typeof parsed.on !== "object" ||
      parsed.on === null
    ) {
      return [`.github/workflows/${name} must declare required triggers`];
    }
    // Existing pinned callers remain valid; new callers can also enforce main pushes.
    const { push, ...otherTriggers } = parsed.on as Record<string, unknown>;
    if (
      push !== undefined &&
      JSON.stringify(push) !== JSON.stringify({ branches: ["main"] })
    ) {
      return [`.github/workflows/${name} must restrict push to main`];
    }
    const triggers = Object.keys(otherTriggers).sort();
    if (triggers.join(",") !== [...expectedTriggers].sort().join(",")) {
      return [
        `.github/workflows/${name} must declare only ${expectedTriggers.join(" and ")}`,
      ];
    }
    if (name === "quarantine-policy.yml") {
      const invalidTrigger = Object.values(otherTriggers).some(
        (value) =>
          value !== null &&
          (typeof value !== "object" || Object.keys(value).length !== 0),
      );
      if (invalidTrigger) {
        return [
          `.github/workflows/${name} must not filter enforcement triggers`,
        ];
      }
    }
    if (name === "quarantine-prune.yml") {
      const schedule = otherTriggers.schedule;
      if (
        !Array.isArray(schedule) ||
        schedule.length !== 1 ||
        typeof schedule[0] !== "object" ||
        schedule[0] === null ||
        !("cron" in schedule[0]) ||
        typeof schedule[0].cron !== "string" ||
        Object.keys(schedule[0]).length !== 1 ||
        !DAILY_CRON.test(schedule[0].cron)
      ) {
        return [`.github/workflows/${name} must declare one daily schedule`];
      }
    }
    if (
      !("permissions" in parsed) ||
      typeof parsed.permissions !== "object" ||
      parsed.permissions === null
    ) {
      return [`.github/workflows/${name} must grant only contents read`];
    }
    const workflowPermissions = Object.entries(parsed.permissions);
    if (
      workflowPermissions.length !== 1 ||
      workflowPermissions[0]?.[0] !== "contents" ||
      workflowPermissions[0]?.[1] !== "read"
    ) {
      return [`.github/workflows/${name} must grant only contents read`];
    }
    if (!("jobs" in parsed)) {
      return [`.github/workflows/${name} must declare one caller job`];
    }
    const jobs = parsed.jobs;
    if (
      typeof jobs !== "object" ||
      jobs === null ||
      Object.keys(jobs).length !== 1
    ) {
      return [`.github/workflows/${name} must declare one caller job`];
    }
    const job = Object.values(jobs).at(0);
    if (
      typeof job !== "object" ||
      job === null ||
      !("uses" in job) ||
      job.uses !== target
    ) {
      return [`.github/workflows/${name} must use ${target} exactly once`];
    }
    const expectedJobKeys =
      name === "quarantine-policy.yml"
        ? ["if", "name", "permissions", "uses"]
        : ["if", "name", "permissions", "secrets", "uses"];
    const jobKeys = Object.keys(job).sort();
    const withIndex = jobKeys.indexOf("with");
    if (withIndex !== -1) {
      jobKeys.splice(withIndex, 1);
    }
    if (jobKeys.join(",") !== expectedJobKeys.join(",")) {
      return [
        `.github/workflows/${name} must contain only the canonical caller job fields`,
      ];
    }
    if ("with" in job) {
      if (typeof job.with !== "object" || job.with === null) {
        return [
          `.github/workflows/${name} with must contain only string runs-on and bun-roots inputs`,
        ];
      }
      const inputs = job.with as Record<string, unknown>;
      if (
        Object.keys(inputs).some(
          (key) => key !== "runs-on" && key !== "bun-roots",
        ) ||
        Object.values(inputs).some((value) => typeof value !== "string")
      ) {
        return [
          `.github/workflows/${name} with must contain only string runs-on and bun-roots inputs`,
        ];
      }
      if (inputs["runs-on"] !== undefined) {
        let runsOn: unknown;
        try {
          runsOn = JSON.parse(inputs["runs-on"] as string);
        } catch {
          return [
            `.github/workflows/${name} runs-on must be a non-empty JSON array of non-empty strings`,
          ];
        }
        if (
          !Array.isArray(runsOn) ||
          runsOn.length === 0 ||
          runsOn.some(
            (label) => typeof label !== "string" || label.length === 0,
          )
        ) {
          return [
            `.github/workflows/${name} runs-on must be a non-empty JSON array of non-empty strings`,
          ];
        }
      }
    }
    const expectedCondition = `github.repository == '${expectedRepository}'`;
    if (!("if" in job) || job.if !== expectedCondition) {
      return [
        `.github/workflows/${name} must use only the exact repository guard ${expectedCondition}`,
      ];
    }
    if (
      !("permissions" in job) ||
      typeof job.permissions !== "object" ||
      job.permissions === null
    ) {
      return [
        `.github/workflows/${name} caller job must grant only contents read`,
      ];
    }
    const jobPermissions = Object.entries(job.permissions);
    if (
      jobPermissions.length !== 1 ||
      jobPermissions[0]?.[0] !== "contents" ||
      jobPermissions[0]?.[1] !== "read"
    ) {
      return [
        `.github/workflows/${name} caller job must grant only contents read`,
      ];
    }
    if (name === "quarantine-prune.yml") {
      if (
        !("secrets" in job) ||
        typeof job.secrets !== "object" ||
        job.secrets === null
      ) {
        return [
          `.github/workflows/${name} must pass only the quarantine App secrets`,
        ];
      }
      const secrets = Object.entries(job.secrets).sort(([left], [right]) =>
        left.localeCompare(right),
      );
      const expectedSecrets = [
        ["CHANGELOG_APP_ID", "${{ secrets.CHANGELOG_APP_ID }}"],
        [
          "CHANGELOG_APP_PRIVATE_KEY",
          "${{ secrets.CHANGELOG_APP_PRIVATE_KEY }}",
        ],
      ];
      if (JSON.stringify(secrets) !== JSON.stringify(expectedSecrets)) {
        return [
          `.github/workflows/${name} must pass only the quarantine App secrets`,
        ];
      }
    }
    return [];
  });
};

const run = () => {
  const root = process.cwd();
  const bunRoots = readBunRoots(root, process.env.BUN_ROOTS);
  if (process.argv.includes("--bun-roots-output")) {
    const output = process.env.GITHUB_OUTPUT;
    if (output === undefined) fail("GITHUB_OUTPUT is required");
    const sparse = bunRoots.flatMap((bunRoot) =>
      ["bun.lock", "bunfig.toml", "package.json", ".npmrc"].map((file) =>
        bunRoot === "." ? file : `${bunRoot}/${file}`,
      ),
    );
    // Only tracked files: the commit step stages each path, and a pathspec
    // that matches nothing fails it.
    const prunePaths = trackedQuarantineFiles(root, bunRoots);
    const delimiter = "BUN_ROOTS_OUTPUT";
    const append = (name: string, values: string[]) =>
      writeFileSync(
        output,
        `${name}<<${delimiter}\n${values.join("\n")}\n${delimiter}\n`,
        { flag: "a" },
      );
    append("sparse-checkout", sparse);
    append("prune-paths", prunePaths);
    const escaped = prunePaths.map((value) =>
      value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&"),
    );
    writeFileSync(output, `allowed-path-regex=^(${escaped.join("|")})$\n`, {
      flag: "a",
    });
    return;
  }
  if (process.argv.includes("--prune")) {
    const result = pruneRepositoryExcludes({ root, bunRoots, now: new Date() });
    console.log(`removed ${result} expired quarantine exclude(s)`);
    return;
  }

  const eventName = process.env.GITHUB_EVENT_NAME ?? "push";
  const result = checkRepositoryPolicy({
    root,
    bunRoots,
    eventName,
    now: new Date(),
  });
  const expectedRef = process.argv[2];
  if (expectedRef !== undefined) {
    const expectedRepository = process.argv[3];
    if (expectedRepository === undefined) {
      fail("the caller repository is required with the shared policy ref");
    }
    result.errors.push(
      ...validateCallerWorkflowRefs({
        expectedRef,
        expectedRepository,
        policyWorkflow: readFileSync(
          path.join(root, ".github/workflows/quarantine-policy.yml"),
          "utf8",
        ),
        pruneWorkflow: pathEntryExists(
          path.join(root, ".github/workflows/quarantine-prune.yml"),
        )
          ? readFileSync(
              path.join(root, ".github/workflows/quarantine-prune.yml"),
              "utf8",
            )
          : undefined,
      }),
    );
  }
  for (const warning of result.warnings)
    console.warn(warningAnnotation(warning));
  if (result.errors.length > 0) fail(result.errors.join("\n\n"));
  console.log(`package quarantine policy validated`);
};

if (import.meta.main) run();
