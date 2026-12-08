import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const READ_RETRY_DELAYS_MS = [1000, 3000];
const QUEUE_REJECTION =
  "A pull request for this branch has been added to a merge queue. Branches that are queued for merging cannot be updated. To modify this branch, dequeue the associated pull request.";
const DEQUEUE_EVENT = "RemovedFromMergeQueueEvent";
const AUTO_MERGE_DISABLED_EVENT = "AutoMergeDisabledEvent";
const MANUAL_DEQUEUE_REASON = "manual";
const BOT_ACTOR = "Bot";
const ARMING_RETRY = "retry";
const ARMING_HOLD = "hold";
// Check results and commit statuses a required check cannot pass with.
const FAILED_CHECK_CONCLUSIONS = new Set([
  "ACTION_REQUIRED",
  "CANCELLED",
  "FAILURE",
  "STARTUP_FAILURE",
  "TIMED_OUT",
]);
const FAILED_STATUS_STATES = new Set(["ERROR", "FAILURE"]);
const MAX_CHECK_PAGES = 10;

const CHECK_CONTEXTS = `contexts(first:100, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on CheckRun { name conclusion isRequired(pullRequestNumber:$number) }
          ... on StatusContext { context state isRequired(pullRequestNumber:$number) }
        }
      }`;

const query = `query($owner:String!, $name:String!, $base:String!, $number:Int!, $hasPullRequest:Boolean!) {
  repository(owner:$owner, name:$name) {
    ref(qualifiedName:$base) { target { oid } }
    pullRequest(number:$number) @include(if:$hasPullRequest) {
      number state baseRefName headRefName headRefOid isCrossRepository
      mergeable mergeStateStatus
      autoMergeRequest { enabledAt }
      mergeQueueEntry { id }
      commits(last:1) { nodes { commit { committedDate } } }
      timelineItems(last:1, itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT, AUTO_MERGE_DISABLED_EVENT]) {
        nodes {
          __typename
          ... on RemovedFromMergeQueueEvent { createdAt reason }
          ... on AutoMergeDisabledEvent { createdAt disabler { __typename login } }
        }
      }
    }
  }
}`;

// The release head's checks, one page at a time. Read apart from the release
// state so a token that may not read them still keeps that state.
const checksQuery = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      commits(last:1) { nodes { commit { oid statusCheckRollup { ${CHECK_CONTEXTS} } } } }
    }
  }
}`;

const timestamp = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : null;

const describeUnarming = (event) => {
  if (event.__typename === DEQUEUE_EVENT) {
    return {
      // A maintainer's own dequeue is a decision; every other reason
      // (failed_checks, merge_conflict) is the queue reporting a result.
      human: event.reason === MANUAL_DEQUEUE_REASON,
      cause: `removed from the merge queue (${event.reason}) at ${event.createdAt}`,
    };
  }
  // A null disabler (deleted account) cannot be attributed to automation, so
  // it holds rather than re-arming on its own.
  const login = event.disabler?.login;
  return {
    human: event.disabler?.__typename !== BOT_ACTOR,
    cause: login ? `auto-merge disabled by ${login}` : "auto-merge disabled",
  };
};

const validateUnarmingEvent = (event) => {
  if (timestamp(event?.createdAt) === null) return false;
  if (event.__typename === DEQUEUE_EVENT)
    return typeof event.reason === "string";
  if (event.__typename !== AUTO_MERGE_DISABLED_EVENT) return false;
  if (event.disabler === null) return true;
  return (
    typeof event.disabler?.__typename === "string" &&
    typeof event.disabler?.login === "string"
  );
};

const checkContexts = (commit) => {
  const rollup = commit?.statusCheckRollup;
  if (rollup === null) return { nodes: [], next: null };
  const contexts = rollup?.contexts;
  if (
    !Array.isArray(contexts?.nodes) ||
    typeof contexts.pageInfo?.hasNextPage !== "boolean"
  ) {
    return null;
  }
  if (contexts.pageInfo.hasNextPage) {
    return typeof contexts.pageInfo.endCursor === "string"
      ? { nodes: contexts.nodes, next: contexts.pageInfo.endCursor }
      : null;
  }
  return { nodes: contexts.nodes, next: null };
};

const failedRequiredCheck = (context) => {
  if (context?.__typename === "CheckRun") {
    if (
      typeof context.name !== "string" ||
      typeof context.isRequired !== "boolean" ||
      (context.conclusion !== null && typeof context.conclusion !== "string")
    ) {
      throw new Error("GitHub returned incomplete release PR checks");
    }
    return context.isRequired &&
      FAILED_CHECK_CONCLUSIONS.has(context.conclusion)
      ? context.name
      : null;
  }
  if (context?.__typename === "StatusContext") {
    if (
      typeof context.context !== "string" ||
      typeof context.isRequired !== "boolean" ||
      typeof context.state !== "string"
    ) {
      throw new Error("GitHub returned incomplete release PR checks");
    }
    return context.isRequired && FAILED_STATUS_STATES.has(context.state)
      ? context.context
      : null;
  }
  throw new Error("GitHub returned incomplete release PR checks");
};

// Why an armed PR cannot merge as it stands, or null while it still can. A
// batch that conflicts with its base or fails a required check would wait
// armed forever, so it is rebuilt instead of preserved.
const armedBlocker = (pr, contexts) => {
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
    return "it conflicts with its base";
  }
  const failed = contexts.map(failedRequiredCheck).filter((name) => name);
  return failed.length > 0
    ? `required checks failed: ${[...new Set(failed)].sort().join(", ")}`
    : null;
};

const classifyRelease = ({ sourceSha, base, repository, contexts = [] }) => {
  if (
    !repository?.ref?.target?.oid ||
    !Object.hasOwn(repository, "pullRequest")
  ) {
    throw new Error("GitHub returned incomplete release state");
  }
  if (repository.ref.target.oid !== sourceSha) return { status: "stale" };
  const pr = repository.pullRequest;
  if (pr === null) return { status: "mutable", pullRequest: null };
  if (
    !pr ||
    !Number.isSafeInteger(pr.number) ||
    pr.number <= 0 ||
    !/^[0-9a-f]{40}$/.test(pr.headRefOid) ||
    typeof pr.isCrossRepository !== "boolean" ||
    !["OPEN", "CLOSED", "MERGED"].includes(pr.state) ||
    typeof pr.baseRefName !== "string" ||
    typeof pr.headRefName !== "string" ||
    !Object.hasOwn(pr, "autoMergeRequest") ||
    !Object.hasOwn(pr, "mergeQueueEntry") ||
    typeof pr.mergeable !== "string" ||
    typeof pr.mergeStateStatus !== "string" ||
    !Array.isArray(pr.timelineItems?.nodes) ||
    !pr.timelineItems.nodes.every(validateUnarmingEvent) ||
    !Array.isArray(pr.commits?.nodes) ||
    timestamp(pr.commits.nodes.at(0)?.commit?.committedDate) === null
  ) {
    throw new Error("GitHub returned incomplete release PR state");
  }
  if (
    pr.state !== "OPEN" ||
    pr.baseRefName !== base ||
    pr.headRefName !== `changeset-release/${base}` ||
    pr.isCrossRepository
  ) {
    return { status: "stale" };
  }
  if (pr.mergeQueueEntry !== null) return { status: "frozen", pullRequest: pr };
  if (pr.autoMergeRequest !== null) {
    const cause = armedBlocker(pr, contexts);
    return cause === null
      ? { status: "frozen", pullRequest: pr }
      : { status: "stuck", pullRequest: pr, cause };
  }
  const event = pr.timelineItems.nodes.at(0);
  if (!event) return { status: "mutable", pullRequest: pr };
  // Nothing is queued, so the batch contents stay updatable. Only re-arming
  // needs care: a maintainer's decision holds until they act, while an
  // automatic removal is retried once the batch has been rewritten since.
  const { human, cause } = describeUnarming(event);
  const rewritten =
    timestamp(pr.commits.nodes.at(0).commit.committedDate) >
    timestamp(event.createdAt);
  return {
    status: "unarmed",
    pullRequest: pr,
    arming: !human && rewritten ? ARMING_RETRY : ARMING_HOLD,
    cause,
  };
};

export const isQueueRejection = (result) => {
  if (
    result.error ||
    result.signal ||
    !Number.isInteger(result.status) ||
    result.status <= 0
  )
    return false;
  // Bun emits successful script command echoes on stderr. Anything else
  // there must be an error annotation we can classify, or remains a failure.
  if (
    (result.stderr ?? "")
      .split(/\r?\n/)
      .some(
        (line) =>
          line.trim() !== "" &&
          !line.startsWith("$ ") &&
          !/^::error(?: |::)/.test(line),
      )
  )
    return false;
  const errors = `${result.stdout}\n${result.stderr}`
    .split(/\r?\n/)
    .filter((line) => /^::error(?: |::)/.test(line));
  return (
    errors.length > 0 &&
    errors.every((line) => {
      const message = line
        .slice(line.indexOf("::", 2) + 2)
        .replace(/%0[AD]/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^HttpError: /, "");
      return (
        message ===
        `${QUEUE_REJECTION} - https://docs.github.com/articles/about-protected-branches`
      );
    })
  );
};

const output = (name, value) => {
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
};

const run = (command, args, options = {}) =>
  spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });

export const createRuntime = ({
  env = process.env,
  execute = run,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  report = console.log,
  setOutput = output,
} = {}) => {
  const repository = env.GITHUB_REPOSITORY;
  const base = env.GITHUB_REF_NAME;
  const sourceSha = env.GITHUB_SHA;
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") ||
    !base ||
    !/^[0-9a-f]{40}$/.test(sourceSha ?? "")
  ) {
    throw new Error("A repository, base branch, and source SHA are required");
  }
  const [owner, name] = repository.split("/");
  const head = `changeset-release/${base}`;

  const gh = async (args, { read = false, allowMissing = false } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const result = execute("gh", ["api", ...args], { env });
      if (result.status === 0)
        return result.stdout.trim() ? JSON.parse(result.stdout) : null;
      if (allowMissing && /HTTP 404/.test(result.stderr)) return null;
      if (
        read &&
        attempt < READ_RETRY_DELAYS_MS.length &&
        /HTTP (429|5\d\d)/.test(result.stderr)
      ) {
        await sleep(READ_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw new Error(
        `GitHub request failed: ${result.error?.message ?? result.stderr}`,
      );
    }
  };

  const inspect = async () => {
    // REST's owner-qualified head filter excludes fork PRs before the bound
    // is applied. GraphQL headRefName alone also matches unrelated forks.
    const pulls = await gh(
      [
        "--method",
        "GET",
        `repos/${repository}/pulls`,
        "-f",
        `head=${owner}:${head}`,
        "-f",
        `base=${base}`,
        "-f",
        "state=open",
        "-f",
        "per_page=2",
      ],
      { read: true },
    );
    if (
      !Array.isArray(pulls) ||
      pulls.some((pr) => !Number.isSafeInteger(pr?.number) || pr.number <= 0)
    ) {
      throw new Error("GitHub returned incomplete release PR lookup");
    }
    if (pulls.length > 1)
      throw new Error("Multiple open release PRs share the release branch");
    const pullNumber = pulls[0]?.number;
    const response = await gh(
      [
        "graphql",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `base=refs/heads/${base}`,
        "-F",
        `number=${pullNumber ?? 0}`,
        "-F",
        `hasPullRequest=${pullNumber !== undefined}`,
      ],
      { read: true },
    );
    if (response.errors?.length)
      throw new Error("GitHub could not resolve release state");
    const repositoryState =
      pullNumber === undefined
        ? { ...response.data?.repository, pullRequest: null }
        : response.data?.repository;
    const pr = repositoryState?.pullRequest;
    // Only an armed, unqueued PR that does not already conflict is judged by
    // its checks.
    const judged =
      pr?.autoMergeRequest !== null &&
      pr?.autoMergeRequest !== undefined &&
      pr?.mergeQueueEntry === null &&
      pr?.mergeable !== "CONFLICTING" &&
      pr?.mergeStateStatus !== "DIRTY" &&
      /^[0-9a-f]{40}$/.test(pr?.headRefOid ?? "");
    const contexts = judged ? await readChecks(pullNumber, pr) : [];
    if (contexts === null) return { status: "stale" };
    return classifyRelease({
      sourceSha,
      base,
      repository: repositoryState,
      contexts,
    });
  };

  // Every check on the release head; null when the head moved mid-read. A
  // read GitHub refuses (a token without access to commit statuses) leaves
  // the PR judged by its mergeability alone, as before checks were read.
  const readChecks = async (pullNumber, pr) => {
    const contexts = [];
    let after = null;
    for (let pages = 0; pages === 0 || after !== null; pages++) {
      if (pages >= MAX_CHECK_PAGES)
        throw new Error("Release PR checks exceed the pages read");
      let response;
      try {
        response = await gh(
          [
            "graphql",
            "-f",
            `query=${checksQuery}`,
            "-f",
            `owner=${owner}`,
            "-f",
            `name=${name}`,
            "-F",
            `number=${pullNumber}`,
            ...(after === null ? [] : ["-f", `after=${after}`]),
          ],
          { read: true },
        );
      } catch (error) {
        report(
          `::warning::Could not read the checks of release PR #${pullNumber} (${error.message}); judging it by its mergeability alone.`,
        );
        return [];
      }
      if (response?.errors?.length) {
        report(
          `::warning::GitHub refused the checks of release PR #${pullNumber}; judging it by its mergeability alone.`,
        );
        return [];
      }
      const commit =
        response?.data?.repository?.pullRequest?.commits?.nodes?.at(0)?.commit;
      if (typeof commit?.oid !== "string")
        throw new Error("GitHub returned incomplete release PR checks");
      if (commit.oid !== pr.headRefOid) return null;
      const page = checkContexts(commit);
      if (page === null)
        throw new Error("GitHub returned incomplete release PR checks");
      contexts.push(...page.nodes);
      after = page.next;
    }
    return contexts;
  };

  // A stuck batch is armed but cannot merge as it stands, so it is rebuilt.
  const updatable = (state) =>
    state.status === "mutable" ||
    state.status === "unarmed" ||
    state.status === "stuck";

  const publish = (state) => {
    setOutput("status", state.status);
    setOutput("may-update", updatable(state) ? "true" : "false");
  };

  const defer = (state) => {
    if (state.status === "stale") {
      report(
        "::notice::Deferring release maintenance because the source or PR snapshot changed.",
      );
      return false;
    }
    if (state.status === "frozen") {
      report(
        `::notice::Release PR #${state.pullRequest.number} is armed or queued; preserving this batch.`,
      );
      return false;
    }
    throw new Error(`Unknown release state: ${state.status}`);
  };

  // Rewriting the batch is safe whenever nothing is queued, so an unarmed PR
  // still takes new changesets.
  const mayUpdate = (state) => {
    publish(state);
    if (updatable(state)) return true;
    return defer(state);
  };

  // Arming is the decision that must not be taken back from a maintainer.
  const mayArm = (state) => {
    publish(state);
    if (state.status === "mutable") return true;
    if (state.status === "stuck") {
      report(
        `::notice::Release PR #${state.pullRequest.number} is already armed; its rebuilt batch merges once it can.`,
      );
      return false;
    }
    if (state.status !== "unarmed") return defer(state);
    if (state.arming === ARMING_RETRY) return true;
    report(
      `::notice::Release PR #${state.pullRequest.number} is not armed (${state.cause}); leaving this batch for a maintainer.`,
    );
    return false;
  };

  const announce = (state) => {
    if (state.status === "stuck") {
      report(
        `::notice::Release PR #${state.pullRequest.number} is armed but cannot merge (${state.cause}); rebuilding this batch.`,
      );
      return;
    }
    if (state.status !== "unarmed") return;
    if (state.arming === ARMING_RETRY) {
      report(
        `::notice::Release PR #${state.pullRequest.number} was rewritten after ${state.cause}; re-arming it.`,
      );
      return;
    }
    const message = `Release PR #${state.pullRequest.number} is current but not armed (${state.cause}). Re-arm it to merge, or close it to start a replacement batch.`;
    // A push run is attributed to the commit that triggered it, so failing
    // there reads as that commit's own failure; it only annotates, and its
    // version step still folds the new changeset into the batch. Other events
    // fail for attention, and only on a hold: inspection runs before
    // versioning, so a retry is a run that re-arms itself at the merge step.
    if (env.GITHUB_EVENT_NAME === "push") {
      report(`::warning::${message}`);
      return;
    }
    throw new Error(message);
  };

  return {
    inspect: async () => {
      const state = await inspect();
      const updatable = mayUpdate(state);
      announce(state);
      return updatable;
    },
    version: async () => {
      if (!mayUpdate(await inspect())) return;
      if (!env.CHANGESETS_ENTRYPOINT)
        throw new Error("CHANGESETS_ENTRYPOINT is required");
      const result = execute(process.execPath, [env.CHANGESETS_ENTRYPOINT], {
        env,
      });
      if (isQueueRejection(result)) {
        publish({ status: "frozen" });
        report(
          "::notice::Release PR entered the merge queue during versioning; deferring this update.",
        );
        return;
      }
      report(result.stdout ?? "");
      report(result.stderr ?? "");
      if (result.error || result.status !== 0)
        throw new Error(
          `Changesets failed (${result.status ?? result.error?.message})`,
        );
    },
    cleanup: async () => {
      const state = await inspect();
      if (!mayUpdate(state)) return;
      if (state.pullRequest) {
        await gh([
          "--method",
          "PATCH",
          `repos/${repository}/pulls/${state.pullRequest.number}`,
          "-f",
          "state=closed",
        ]);
        report(
          `::notice::Closed stale release PR #${state.pullRequest.number}.`,
        );
      }
      const ref = await gh([`repos/${repository}/git/ref/heads/${head}`], {
        read: true,
        allowMissing: true,
      });
      if (!ref) return;
      // Re-read after closing the PR: a later run or an external actor may
      // have created/armed its replacement before branch deletion.
      const latest = await inspect();
      if (!mayUpdate(latest) || latest.pullRequest) return;
      await gh([
        "--method",
        "DELETE",
        `repos/${repository}/git/refs/heads/${head}`,
      ]);
      report(`::notice::Deleted stale branch ${head}.`);
    },
    merge: async () => {
      const state = await inspect();
      if (!mayArm(state) || !state.pullRequest) return;
      if (!env.RELEASE_MERGE_COMMAND)
        throw new Error("RELEASE_MERGE_COMMAND is required");
      const result = execute(
        "bash",
        ["-euo", "pipefail", "-c", env.RELEASE_MERGE_COMMAND],
        {
          env: { ...env, RELEASE_PR_NUMBER: String(state.pullRequest.number) },
        },
      );
      report(result.stdout ?? "");
      report(result.stderr ?? "");
      if (result.error || result.status !== 0) {
        const latest = await inspect();
        if (
          latest.status === "frozen" &&
          latest.pullRequest.number === state.pullRequest.number &&
          latest.pullRequest.headRefOid === state.pullRequest.headRefOid
        ) {
          report(
            "::notice::The same release head was armed or queued during handoff; nothing more to do.",
          );
          return;
        }
        throw new Error(
          "The release merge gate refused the handoff; inspect its verdict above.",
        );
      }
    },
  };
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const runtime = createRuntime();
    const command = process.argv[2];
    if (!Object.hasOwn(runtime, command))
      throw new Error("Expected inspect, version, cleanup, or merge");
    await runtime[command]();
  } catch (error) {
    console.error(
      `::error::${String(error.message).replaceAll("\n", "%0A").replaceAll("\r", "%0D")}`,
    );
    process.exitCode = 1;
  }
}
