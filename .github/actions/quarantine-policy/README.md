# Package quarantine checks

The reusable policy discovers every supported ecosystem in a repository: each
declared Bun install root, a root `pnpm-lock.yaml`, and every tracked `Cargo.lock`. It runs all
applicable checks in one job. npm, Yarn, unlocked JavaScript manifests, and
unlocked Cargo manifests fail closed because they cannot be screened.

## Consumer configuration

### Bun

```toml
[install]
minimumReleaseAge = 432000
minimumReleaseAgeExcludes = [
  "@stll/example", # quarantine-excluded-since: 2026-01-01T00:00:00.000Z
]
```

Each Bun root's `package.json` must contain an explicit `trustedDependencies` string array.
An empty array disables Bun's built-in lifecycle-script allowlist.

### pnpm

Pin `packageManager` to pnpm 10.16.0 or newer in root `package.json`, then add:

```yaml
minimumReleaseAge: 7200
minimumReleaseAgeExclude:
  - "@stll/example" # quarantine-excluded-since: 2026-01-01T00:00:00.000Z
onlyBuiltDependencies: []
```

`dangerouslyAllowAllBuilds` is forbidden. A repository `.npmrc` may not select a
non-default registry.

### Cargo

Every repository with a tracked `Cargo.lock` needs `.cargo/config.toml`:

```toml
[registry]
global-min-publish-age = "5 days"
```

Cargo 1.100 and newer read this key: `cargo update` and every other dependency
resolution skip crates.io versions published less than five days ago, unless
`Cargo.lock` already pins them. The value may count seconds, minutes, hours,
days, or weeks, but it must equal the five-day window. A `[registries.<name>] min-publish-age`
override, if set, must equal it too, and `[resolver] incompatible-publish-age`
may only be `"deny"`, Cargo's default. The lockfile release-age check still
screens every newly locked crates.io version, so a lock produced by an older
Cargo or under an environment override is caught as well.

It also needs `.cargo/quarantine.toml`, even when there are no exceptions:

```toml
# Crate versions admitted before the five-day quarantine.
excludes = [
  # "name@version", # quarantine-expires: 2026-01-01T00:00:00.000Z
]
```

Crates.io sources are accepted. Path and workspace packages have no source and
are not screened. First-party `stella-` and `stella_` crates may also use
`git+https://github.com/stella/<repository>` with an optional `rev`, `tag`, or
`branch` query when `Cargo.lock` pins the source to a full 40-character lowercase
commit; these immutable sources do not need an exception or release-age check.

A third-party crate that is not on crates.io is admitted commit by commit in
`ADMITTED_CARGO_GIT_SOURCES` (`ecosystems.ts`). `Cargo.lock` must name exactly
that repository and commit (`?rev=<commit>#<commit>`), and the release must be
five days old; before that, each crate needs an exception.

## Exceptions and pruning

For a security hotfix, add the exact `"name@version"` with
`quarantine-expires:` set to its publication time plus five days. An expiry more
than five days after the check clock is rejected, preventing a standing bypass.
For a crate, lock the version with a one-off override of Cargo's resolver:
`CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p <name> --precise <version>`.
Any other young version that resolve pulls in needs its own exception.
The daily prune workflow removes the entry after that instant. First-party
`@stll/` packages and `stella-` or `stella_` crates instead use a bare name with
`quarantine-excluded-since:`.

Expired temporary exceptions produce warning annotations on every event. They
are harmless because each exception names one exact version and expires at that
version's publication time plus five days, when the normal release-age gate
admits it. New or changed exceptions that expire more than five days after the
policy clock still fail, as do affected newly locked versions and a missing or
invalid trusted base.

## Reusable workflows

Pin both reusable workflows to the same full commit SHA. Callers may choose a
self-hosted runner with the JSON-array `runs-on` input:

```yaml
jobs:
  quarantine:
    uses: stella/.github/.github/workflows/quarantine-policy.yml@0123456789abcdef0123456789abcdef01234567
    with:
      runs-on: '["self-hosted", "linux", "x64"]'
      bun-roots: |
        .
        plugins/vscode
```

The default is `'["ubuntu-24.04"]'`. Policy callers retain `pull_request` and
`merge_group` triggers and must not declare a schedule. A `push` trigger, when
present, must be restricted to `main`. Prune callers use exactly one daily
schedule, for example:

```yaml
on:
  schedule:
    - cron: "11 4 * * *"
```

`bun-roots` accepts newline- or space-separated repository-relative directories
and defaults to empty: empty = the repository root when it has a tracked
`bun.lock`. The repository root is always included when it has a tracked
`bun.lock`. Every entry must be unique and normalised, must not be absolute or
contain `..`, and must name an existing directory containing `bun.lock`. Pass
the same input to the policy and prune workflows; the prune workflow forwards
it to its policy job.

Repositories outside the `stella` organization need no prune caller and carry
no schedule on their policy caller.

The prune workflow stores no artifacts, so private repositories can call it on
self-hosted runners that forbid artifact storage.
