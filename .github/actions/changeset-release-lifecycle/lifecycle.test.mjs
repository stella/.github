import assert from "node:assert/strict";
import { test } from "node:test";

import { createRuntime, isQueueRejection } from "./lifecycle.mjs";

const SOURCE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const HEAD_SHA = "c".repeat(40);
const UNARMED_AT = "2026-09-14T10:00:00Z";
const BEFORE_UNARMING = "2026-09-14T09:00:00Z";
const AFTER_UNARMING = "2026-09-14T11:00:00Z";
const QUEUE_REJECTION =
  "A pull request for this branch has been added to a merge queue. " +
  "Branches that are queued for merging cannot be updated. To modify this " +
  "branch, dequeue the associated pull request.";
const QUEUE_REJECTION_LINE = `::error::${QUEUE_REJECTION} - https://docs.github.com/articles/about-protected-branches`;

const environment = {
  GITHUB_REPOSITORY: "stella/stella",
  GITHUB_REF_NAME: "main",
  GITHUB_SHA: SOURCE_SHA,
  CHANGESETS_ENTRYPOINT: "/runner/changesets-entrypoint.mjs",
  RELEASE_MERGE_COMMAND: 'bun scripts/merge-bar.ts "$RELEASE_PR_NUMBER"',
};

const releasePullRequest = (overrides = {}) => ({
  number: 42,
  headRefOid: HEAD_SHA,
  state: "OPEN",
  baseRefName: "main",
  headRefName: "changeset-release/main",
  isCrossRepository: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  autoMergeRequest: null,
  mergeQueueEntry: null,
  commits: {
    nodes: [
      {
        commit: {
          oid: HEAD_SHA,
          committedDate: BEFORE_UNARMING,
          statusCheckRollup: null,
        },
      },
    ],
  },
  timelineItems: { nodes: [] },
  ...overrides,
});

const ARMED = { enabledAt: "2026-09-08T10:00:00Z" };

const checkRun = (name, conclusion, isRequired = true) => ({
  __typename: "CheckRun",
  name,
  conclusion,
  isRequired,
});

const checksPage = (nodes, endCursor = null) => ({
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
  nodes,
});

const headWithChecks = (contexts, oid = HEAD_SHA) => ({
  nodes: [
    {
      commit: {
        oid,
        committedDate: BEFORE_UNARMING,
        statusCheckRollup: { contexts },
      },
    },
  ],
});

const armedRepository = (overrides = {}) =>
  repository({
    pullRequest: releasePullRequest({ autoMergeRequest: ARMED, ...overrides }),
  });

const dequeued = (reason) => ({
  __typename: "RemovedFromMergeQueueEvent",
  createdAt: UNARMED_AT,
  reason,
});

const autoMergeDisabled = (disabler) => ({
  __typename: "AutoMergeDisabledEvent",
  createdAt: UNARMED_AT,
  disabler,
});

const unarmedRepository = (event, committedDate = BEFORE_UNARMING) =>
  repository({
    pullRequest: releasePullRequest({
      commits: { nodes: [{ commit: { committedDate } }] },
      timelineItems: { nodes: [event] },
    }),
  });

const repository = ({
  baseSha = SOURCE_SHA,
  pullRequest = releasePullRequest(),
  restPulls = pullRequest === null ? [] : [{ number: pullRequest.number }],
} = {}) => ({
  ref: { target: { oid: baseSha } },
  pullRequest,
  restPulls,
});

const responseFor = (state) =>
  (() => {
    const { restPulls: _restPulls, ...repositoryState } = state;
    return JSON.stringify({ data: { repository: repositoryState } });
  })();

const makeHarness = ({
  states = [repository()],
  extraGhResponses = [],
  mutationGhResponses = [],
  missingBranch = false,
  commandResults = [],
  env = environment,
} = {}) => {
  const calls = [];
  const sleeps = [];
  const reports = [];
  const outputs = [];
  const queuedStates = [...states];
  const queuedGhResponses = [...extraGhResponses];
  const queuedMutationGhResponses = [...mutationGhResponses];
  const queuedCommandResults = [...commandResults];

  const execute = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "gh") {
      const response = queuedGhResponses.shift();
      if (response !== undefined) return response;
      if (args[1] === "--method" && args[2] === "GET") {
        if (args[3].endsWith("/pulls")) {
          const state = queuedStates[0];
          return {
            status: 0,
            stdout: JSON.stringify(state.restPulls ?? [{ number: 42 }]),
            stderr: "",
          };
        }
      }
      if (
        missingBranch &&
        ((args[1] === "--method" && args[3]?.includes("/git/ref/heads/")) ||
          args[1]?.includes("/git/ref/heads/"))
      ) {
        return { status: 1, stdout: "", stderr: "HTTP 404" };
      }
      if (
        args[1] === "--method" &&
        (args[2] === "PATCH" || args[2] === "DELETE")
      ) {
        return (
          queuedMutationGhResponses.shift() ?? {
            status: 0,
            stdout: "{}",
            stderr: "",
          }
        );
      }
      if (args[1] === "graphql") {
        const state =
          queuedStates.length > 1 ? queuedStates.shift() : queuedStates[0];
        return { status: 0, stdout: responseFor(state), stderr: "" };
      }
      return { status: 0, stdout: "{}", stderr: "" };
    }
    return (
      queuedCommandResults.shift() ?? { status: 0, stdout: "", stderr: "" }
    );
  };

  const runtime = createRuntime({
    env,
    execute,
    sleep: async (delay) => sleeps.push(delay),
    report: (message) => reports.push(message),
    setOutput: (name, value) => outputs.push({ name, value }),
  });

  return { calls, outputs, reports, runtime, sleeps };
};

const mutationCalls = (calls) =>
  calls.filter(
    ({ command, args }) =>
      (command === "gh" &&
        args[1] === "--method" &&
        (args[2] === "PATCH" || args[2] === "DELETE") &&
        (args[3]?.startsWith("repos/") ?? false)) ||
      command === "bash" ||
      command === process.execPath,
  );

test("frozen and stale states prevent every lifecycle mutation", async () => {
  const states = {
    frozen: repository({
      pullRequest: releasePullRequest({
        autoMergeRequest: { enabledAt: "2026-09-08T10:00:00Z" },
      }),
    }),
    queued: repository({
      pullRequest: releasePullRequest({ mergeQueueEntry: { id: "queue-1" } }),
    }),
    stale: repository({ baseSha: OTHER_SHA }),
  };

  for (const [name, state] of Object.entries(states)) {
    const harness = makeHarness({ states: [state] });

    for (const operation of ["version", "cleanup", "merge"]) {
      await harness.runtime[operation]();
    }

    assert.deepEqual(
      mutationCalls(harness.calls),
      [],
      `${name} state must not invoke version, cleanup, or merge mutations`,
    );
    assert.deepEqual(
      harness.outputs.filter(({ name: output }) => output === "may-update"),
      Array.from({ length: 3 }, () => ({ name: "may-update", value: "false" })),
    );
  }
});

test("inspection is repeatable and never mutates the release branch", async () => {
  const harness = makeHarness({ states: [repository()] });

  assert.equal(await harness.runtime.inspect(), true);
  assert.equal(await harness.runtime.inspect(), true);

  assert.equal(
    harness.calls.filter(({ command }) => command === "gh").length,
    4,
  );
  assert.deepEqual(harness.sleeps, []);
  assert.deepEqual(harness.outputs, [
    { name: "status", value: "mutable" },
    { name: "may-update", value: "true" },
    { name: "status", value: "mutable" },
    { name: "may-update", value: "true" },
  ]);
  assert.equal(
    harness.outputs.some(({ name }) => name === "pr-number"),
    false,
    "lifecycle inspection must not overwrite the upstream action's PR output",
  );
});

test("incomplete GitHub state fails closed before any mutation", async () => {
  const missingPullRequestFields = [
    "number",
    "headRefOid",
    "isCrossRepository",
    "mergeable",
    "mergeStateStatus",
    "autoMergeRequest",
    "mergeQueueEntry",
    "commits",
    "timelineItems",
  ].map((field) => {
    const pullRequest = releasePullRequest();
    delete pullRequest[field];
    return repository({ pullRequest });
  });
  const incompleteUnarmingEvents = [
    { __typename: "RemovedFromMergeQueueEvent", createdAt: UNARMED_AT },
    { __typename: "RemovedFromMergeQueueEvent", reason: "failed_checks" },
    { __typename: "AutoMergeDisabledEvent", createdAt: UNARMED_AT },
    autoMergeDisabled({ __typename: "User" }),
    { __typename: "HeadRefForcePushedEvent", createdAt: UNARMED_AT },
  ].map((event) => unarmedRepository(event));
  const incompleteStates = [
    {},
    { ref: { target: {} } },
    { ref: { target: { oid: SOURCE_SHA } } },
    {
      ref: { target: { oid: SOURCE_SHA } },
      pullRequest: {},
    },
    ...missingPullRequestFields,
    ...incompleteUnarmingEvents,
    repository({ pullRequest: releasePullRequest({ commits: { nodes: [] } }) }),
    repository({
      pullRequest: releasePullRequest({
        commits: { nodes: [{ commit: { committedDate: "not a date" } }] },
      }),
    }),
  ];

  for (const state of incompleteStates) {
    const harness = makeHarness({ states: [state] });
    await assert.rejects(
      harness.runtime.inspect(),
      /GitHub returned incomplete release (?:state|PR state|PR lookup)/,
    );
    assert.deepEqual(mutationCalls(harness.calls), []);
  }
});

test("a missing branch and no release PR are a read-only no-op", async () => {
  const harness = makeHarness({
    states: [repository({ pullRequest: null })],
    missingBranch: true,
  });

  assert.equal(await harness.runtime.inspect(), true);
  await harness.runtime.cleanup();
  assert.deepEqual(mutationCalls(harness.calls), []);

  const lookup = harness.calls.find(
    ({ command, args }) =>
      command === "gh" &&
      args[1] === "--method" &&
      args[2] === "GET" &&
      args[3] === "repos/stella/stella/pulls",
  );
  assert.ok(lookup);
  assert.deepEqual(lookup.args.slice(4), [
    "-f",
    "head=stella:changeset-release/main",
    "-f",
    "base=main",
    "-f",
    "state=open",
    "-f",
    "per_page=2",
  ]);
});

test("the mutation detector observes a production-shaped cleanup write", async () => {
  const harness = makeHarness();

  await harness.runtime.cleanup();

  assert.equal(
    mutationCalls(harness.calls).some(
      ({ command, args }) =>
        command === "gh" &&
        args[2] === "PATCH" &&
        args[3] === "repos/stella/stella/pulls/42",
    ),
    true,
  );
});

test("cleanup skips branch deletion when its post-close re-read is frozen", async () => {
  const harness = makeHarness({
    states: [
      repository(),
      repository({
        pullRequest: releasePullRequest({
          mergeQueueEntry: { id: "queue-1" },
        }),
      }),
    ],
  });

  await harness.runtime.cleanup();

  const writes = mutationCalls(harness.calls).filter(
    ({ command }) => command === "gh",
  );
  assert.equal(writes.length, 1);
  assert.equal(writes[0].args[2], "PATCH");
  assert.equal(
    writes.some(({ args }) => args[2] === "DELETE"),
    false,
  );
});

test("cleanup skips branch deletion when its post-close re-read is closed or retargeted", async () => {
  for (const pullRequest of [
    releasePullRequest({ state: "CLOSED" }),
    releasePullRequest({ baseRefName: "release" }),
    releasePullRequest({ headRefName: "other" }),
  ]) {
    const harness = makeHarness({
      states: [repository(), repository({ pullRequest })],
    });

    await harness.runtime.cleanup();

    const writes = mutationCalls(harness.calls).filter(
      ({ command }) => command === "gh",
    );
    assert.equal(writes.length, 1);
    assert.equal(writes[0].args[2], "PATCH");
    assert.equal(
      writes.some(({ args }) => args[2] === "DELETE"),
      false,
      `cleanup must not delete after ${pullRequest.state ?? `${pullRequest.baseRefName}/${pullRequest.headRefName}`} re-read`,
    );
  }
});

test("only the exact queue race is deferrable", () => {
  assert.equal(
    isQueueRejection({ status: 1, stdout: "", stderr: QUEUE_REJECTION_LINE }),
    true,
  );
  assert.equal(
    isQueueRejection({
      status: 1,
      stdout: "",
      stderr: `${QUEUE_REJECTION_LINE}\n::error::permission denied`,
    }),
    false,
  );
  assert.equal(
    isQueueRejection({
      status: 1,
      stdout: "",
      stderr: `${QUEUE_REJECTION_LINE}\nunannotated failure`,
    }),
    false,
  );
  assert.equal(
    isQueueRejection({
      status: 1,
      stdout: "",
      stderr: `::error::${QUEUE_REJECTION} - https://example.test`,
    }),
    false,
  );
  assert.equal(
    isQueueRejection({
      status: null,
      stdout: "",
      stderr: QUEUE_REJECTION_LINE,
    }),
    false,
  );
  assert.equal(
    isQueueRejection({
      status: 1,
      stdout: "",
      stderr: `::error::HttpError: ${QUEUE_REJECTION} - https://docs.github.com/articles/about-protected-branches%0A%0D`,
    }),
    true,
  );
});

test("a queue race during versioning is handled once without retrying the command", async () => {
  const harness = makeHarness({
    commandResults: [{ status: 1, stdout: "", stderr: QUEUE_REJECTION_LINE }],
  });

  await harness.runtime.version();

  assert.equal(
    harness.calls.filter(({ command }) => command === process.execPath).length,
    1,
  );
  assert.deepEqual(harness.sleeps, []);
  assert.deepEqual(harness.outputs.slice(-2), [
    { name: "status", value: "frozen" },
    { name: "may-update", value: "false" },
  ]);
});

test("successful Bun command echoes do not turn a queue deferral into failure", () => {
  assert.equal(
    isQueueRejection({
      status: 1,
      stdout: QUEUE_REJECTION_LINE,
      stderr: "$ bun scripts/version.ts\n",
    }),
    true,
  );
});

test("handoff races converge only when the same release head was armed", async () => {
  for (const headRefOid of [HEAD_SHA, OTHER_SHA]) {
    const harness = makeHarness({
      states: [
        repository(),
        repository({
          pullRequest: releasePullRequest({
            headRefOid,
            mergeQueueEntry: { id: "queued" },
          }),
        }),
      ],
      commandResults: [{ status: 1, stdout: "", stderr: "concurrent handoff" }],
    });
    if (headRefOid === HEAD_SHA) await harness.runtime.merge();
    else
      await assert.rejects(
        harness.runtime.merge(),
        /release merge gate refused/,
      );
    assert.equal(
      harness.calls.filter(({ command }) => command === "bash").length,
      1,
    );
  }
});

test("an ordinary Changesets failure propagates after one attempt", async () => {
  const harness = makeHarness({
    commandResults: [{ status: 1, stdout: "", stderr: "unexpected failure" }],
  });

  await assert.rejects(harness.runtime.version(), /Changesets failed/);
  assert.equal(
    harness.calls.filter(({ command }) => command === process.execPath).length,
    1,
  );
});

test("multiple returned PRs fail closed even when one is from a fork", async () => {
  const harness = makeHarness({
    states: [
      repository({
        restPulls: [{ number: 42 }, { number: 43 }],
      }),
    ],
  });

  await assert.rejects(
    harness.runtime.inspect(),
    /Multiple open release PRs share the release branch/,
  );
  assert.deepEqual(mutationCalls(harness.calls), []);
});

test("read retries are bounded, while mutation failures are never retried", async () => {
  const transientRead = { status: 1, stdout: "", stderr: "HTTP 503" };
  const readHarness = makeHarness({
    extraGhResponses: [transientRead],
  });

  assert.equal(await readHarness.runtime.inspect(), true);
  assert.equal(
    readHarness.calls.filter(({ command }) => command === "gh").length,
    3,
  );
  assert.deepEqual(readHarness.sleeps, [1000]);

  const exhaustedReadHarness = makeHarness({
    extraGhResponses: [transientRead, transientRead, transientRead],
  });
  await assert.rejects(
    exhaustedReadHarness.runtime.inspect(),
    /GitHub request failed/,
  );
  assert.equal(
    exhaustedReadHarness.calls.filter(({ command }) => command === "gh").length,
    3,
  );
  assert.deepEqual(exhaustedReadHarness.sleeps, [1000, 3000]);

  const mutationHarness = makeHarness({
    mutationGhResponses: [{ status: 1, stdout: "", stderr: "HTTP 500" }],
  });

  await assert.rejects(
    mutationHarness.runtime.cleanup(),
    /GitHub request failed/,
  );
  assert.equal(
    mutationHarness.calls.filter(
      ({ command, args }) =>
        command === "gh" &&
        args[1] === "--method" &&
        (args[2] === "PATCH" || args[2] === "DELETE"),
    ).length,
    1,
  );
  assert.deepEqual(mutationHarness.sleeps, []);

  const mergeFailureHarness = makeHarness({
    commandResults: [{ status: 1, stdout: "", stderr: "merge gate failed" }],
  });
  await assert.rejects(
    mergeFailureHarness.runtime.merge(),
    /release merge gate refused the handoff/,
  );
  assert.equal(
    mergeFailureHarness.calls.filter(({ command }) => command === "bash")
      .length,
    1,
  );
  assert.deepEqual(mergeFailureHarness.sleeps, []);
});

test("a successful merge handoff receives the exact release PR number", async () => {
  const harness = makeHarness();

  await harness.runtime.merge();

  const mergeCall = harness.calls.find(({ command }) => command === "bash");
  assert.ok(mergeCall);
  assert.equal(mergeCall.options.env.RELEASE_PR_NUMBER, "42");
  assert.equal(
    mergeCall.options.env.RELEASE_MERGE_COMMAND,
    environment.RELEASE_MERGE_COMMAND,
  );
  assert.deepEqual(harness.sleeps, []);
});

test("an unarmed batch still takes content updates", async () => {
  const state = unarmedRepository(dequeued("failed_checks"));

  const version = makeHarness({ states: [state] });
  await version.runtime.version();
  assert.equal(
    version.calls.filter(({ command }) => command === process.execPath).length,
    1,
  );
  assert.deepEqual(version.outputs, [
    { name: "status", value: "unarmed" },
    { name: "may-update", value: "true" },
  ]);

  const cleanup = makeHarness({
    states: [state, repository({ pullRequest: null })],
  });
  await cleanup.runtime.cleanup();
  assert.deepEqual(
    mutationCalls(cleanup.calls).map(({ args }) => args[2]),
    ["PATCH", "DELETE"],
  );
});

test("an unarmed batch is re-armed only after automation unarmed a superseded head", async () => {
  const cases = [
    { event: dequeued("failed_checks"), head: BEFORE_UNARMING, arms: false },
    { event: dequeued("failed_checks"), head: AFTER_UNARMING, arms: true },
    { event: dequeued("manual"), head: AFTER_UNARMING, arms: false },
    {
      event: autoMergeDisabled({ __typename: "Bot", login: "release-bot" }),
      head: AFTER_UNARMING,
      arms: true,
    },
    {
      event: autoMergeDisabled({ __typename: "User", login: "maintainer" }),
      head: AFTER_UNARMING,
      arms: false,
    },
  ];

  for (const { event, head, arms } of cases) {
    const harness = makeHarness({ states: [unarmedRepository(event, head)] });

    await harness.runtime.merge();

    assert.equal(
      harness.calls.filter(({ command }) => command === "bash").length,
      arms ? 1 : 0,
      `${event.__typename} at ${head} must ${arms ? "" : "not "}re-arm the batch`,
    );
    assert.deepEqual(harness.outputs, [
      { name: "status", value: "unarmed" },
      { name: "may-update", value: "true" },
    ]);
    if (arms) continue;
    assert.ok(
      harness.reports.some((line) =>
        line.startsWith("::notice::Release PR #42 is not armed ("),
      ),
    );
  }
});

test("an unarmed batch with nothing left to try annotates a push run and fails every other event", async () => {
  const held = unarmedRepository(dequeued("failed_checks"));

  const push = makeHarness({
    states: [held],
    env: { ...environment, GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(await push.runtime.inspect(), true);
  assert.deepEqual(push.reports, [
    "::warning::Release PR #42 is current but not armed (removed from the " +
      `merge queue (failed_checks) at ${UNARMED_AT}). Re-arm it to merge, or ` +
      "close it to start a replacement batch.",
  ]);

  for (const event of ["schedule", "workflow_dispatch"]) {
    const harness = makeHarness({
      states: [held],
      env: { ...environment, GITHUB_EVENT_NAME: event },
    });
    await assert.rejects(
      harness.runtime.inspect(),
      /is current but not armed \(removed from the merge queue \(failed_checks\)/,
    );
    assert.deepEqual(harness.reports, []);
  }

  const rewritten = makeHarness({
    states: [unarmedRepository(dequeued("failed_checks"), AFTER_UNARMING)],
    env: { ...environment, GITHUB_EVENT_NAME: "schedule" },
  });
  assert.equal(await rewritten.runtime.inspect(), true);
  assert.deepEqual(rewritten.reports, [
    "::notice::Release PR #42 was rewritten after removed from the merge " +
      `queue (failed_checks) at ${UNARMED_AT}; re-arming it.`,
  ]);
});

test("an armed batch that conflicts with its base is rebuilt, not preserved", async () => {
  for (const overrides of [
    { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
    { mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" },
  ]) {
    const harness = makeHarness({ states: [armedRepository(overrides)] });

    assert.equal(await harness.runtime.inspect(), true);
    await harness.runtime.version();
    await harness.runtime.merge();

    assert.deepEqual(harness.outputs.slice(0, 2), [
      { name: "status", value: "stuck" },
      { name: "may-update", value: "true" },
    ]);
    assert.ok(
      harness.reports.includes(
        "::notice::Release PR #42 is armed but cannot merge (it conflicts with its base); rebuilding this batch.",
      ),
    );
    // The batch is rewritten, and the PR keeps its own arming.
    assert.deepEqual(
      mutationCalls(harness.calls).map(({ command }) => command),
      [process.execPath],
    );
  }
});

test("an armed batch with a failed required check is rebuilt, not preserved", async () => {
  const harness = makeHarness({
    states: [
      armedRepository({
        commits: headWithChecks(
          checksPage([
            checkRun("ci-result", "FAILURE"),
            checkRun("lint", "SUCCESS"),
            {
              __typename: "StatusContext",
              context: "cla",
              state: "ERROR",
              isRequired: true,
            },
          ]),
        ),
      }),
    ],
  });

  assert.equal(await harness.runtime.inspect(), true);
  await harness.runtime.version();

  assert.deepEqual(harness.outputs.slice(0, 2), [
    { name: "status", value: "stuck" },
    { name: "may-update", value: "true" },
  ]);
  assert.ok(
    harness.reports.includes(
      "::notice::Release PR #42 is armed but cannot merge (required checks failed: ci-result, cla); rebuilding this batch.",
    ),
  );
  assert.deepEqual(
    mutationCalls(harness.calls).map(({ command }) => command),
    [process.execPath],
  );
});

test("an armed batch stays preserved while its required checks pass or run", async () => {
  for (const contexts of [
    checksPage([]),
    checksPage([checkRun("ci-result", null), checkRun("lint", "FAILURE", false)]),
    checksPage([checkRun("ci-result", "SUCCESS"), checkRun("cla", "SKIPPED")]),
  ]) {
    const harness = makeHarness({
      states: [
        armedRepository({
          mergeStateStatus: "BLOCKED",
          commits: headWithChecks(contexts),
        }),
      ],
    });

    for (const operation of ["version", "cleanup", "merge"]) {
      await harness.runtime[operation]();
    }

    assert.deepEqual(mutationCalls(harness.calls), []);
    assert.ok(
      harness.reports.includes(
        "::notice::Release PR #42 is armed or queued; preserving this batch.",
      ),
    );
  }
});

test("a required check failure on a later page still rebuilds the batch", async () => {
  const firstPage = armedRepository({
    commits: headWithChecks(
      checksPage([checkRun("lint", "SUCCESS")], "cursor-1"),
    ),
  });
  const laterPage = {
    pullRequest: {
      commits: headWithChecks(checksPage([checkRun("ci-result", "FAILURE")])),
    },
  };
  const harness = makeHarness({ states: [firstPage, firstPage, laterPage] });

  assert.equal(await harness.runtime.inspect(), true);

  const graphqlCalls = harness.calls.filter(
    ({ command, args }) => command === "gh" && args[1] === "graphql",
  );
  assert.equal(graphqlCalls.length, 3);
  assert.equal(
    graphqlCalls[1].args.some((arg) => arg.startsWith("after=")),
    false,
  );
  assert.ok(graphqlCalls[2].args.includes("after=cursor-1"));
  assert.deepEqual(harness.outputs, [
    { name: "status", value: "stuck" },
    { name: "may-update", value: "true" },
  ]);
});

test("a release head that moves while its checks are read defers maintenance", async () => {
  const firstPage = armedRepository({
    commits: headWithChecks(checksPage([], "cursor-1")),
  });
  const movedHead = {
    pullRequest: {
      commits: headWithChecks(
        checksPage([checkRun("ci-result", "FAILURE")]),
        OTHER_SHA,
      ),
    },
  };
  const harness = makeHarness({ states: [firstPage, firstPage, movedHead] });

  assert.equal(await harness.runtime.inspect(), false);
  assert.deepEqual(harness.outputs, [
    { name: "status", value: "stale" },
    { name: "may-update", value: "false" },
  ]);
});

test("armed check state that GitHub returns incomplete fails closed", async () => {
  for (const commits of [
    headWithChecks(checksPage([{ __typename: "CheckRun", name: "ci-result" }])),
    headWithChecks(checksPage([{ __typename: "Unknown" }])),
    headWithChecks({ nodes: [] }),
    { nodes: [{ commit: { committedDate: BEFORE_UNARMING } }] },
  ]) {
    const harness = makeHarness({ states: [armedRepository({ commits })] });
    await assert.rejects(
      harness.runtime.inspect(),
      /GitHub returned incomplete release PR checks/,
    );
    assert.deepEqual(mutationCalls(harness.calls), []);
  }
});

test("checks GitHub will not share leave an armed batch judged by its mergeability", async () => {
  const armed = armedRepository();
  const harness = makeHarness({
    extraGhResponses: [
      { status: 0, stdout: JSON.stringify([{ number: 42 }]), stderr: "" },
      { status: 0, stdout: responseFor(armed), stderr: "" },
      {
        status: 1,
        stdout: "",
        stderr: "GraphQL: Resource not accessible by integration",
      },
    ],
  });

  assert.equal(await harness.runtime.inspect(), false);
  assert.deepEqual(harness.outputs, [
    { name: "status", value: "frozen" },
    { name: "may-update", value: "false" },
  ]);
  assert.ok(
    harness.reports.some((line) =>
      line.startsWith(
        "::warning::Could not read the checks of release PR #42",
      ),
    ),
  );
});

test("a handoff race converges when the same head was armed but cannot merge", async () => {
  const harness = makeHarness({
    states: [
      repository(),
      armedRepository({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
    ],
    commandResults: [{ status: 1, stdout: "", stderr: "concurrent handoff" }],
  });

  await harness.runtime.merge();

  assert.equal(
    harness.calls.filter(({ command }) => command === "bash").length,
    1,
  );
  assert.ok(
    harness.reports.includes(
      "::notice::The same release head was armed or queued during handoff; nothing more to do.",
    ),
  );
});

test("cleanup closes an armed release PR that cannot merge", async () => {
  const harness = makeHarness({
    states: [
      armedRepository({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
      repository({ pullRequest: null }),
    ],
  });

  await harness.runtime.cleanup();

  const writes = mutationCalls(harness.calls).map(({ args }) => args[2]);
  assert.deepEqual(writes, ["PATCH", "DELETE"]);
});
