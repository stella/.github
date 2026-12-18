// Test support for commit.sh: a fake `gh` and a git environment that ignores
// the machine's configuration.

// Records every invocation and answers the handful of calls commit.sh makes.
// Branch refs are kept in a file so create, read, and delete stay consistent
// within one run; GraphQL request bodies are kept for payload assertions.
export const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\037' "$@" >> "$FAKE_GH_LOG"
printf '\\n' >> "$FAKE_GH_LOG"
refs="$FAKE_GH_DIR/refs"
case "$1 $2" in
  "api graphql")
    n="$(find "$FAKE_GH_DIR" -name 'request-*' | wc -l | tr -d ' ')"
    n=$((n + 1))
    for ((i = 1; i <= $#; i++)); do
      if [ "\${!i}" = "--input" ]; then
        j=$((i + 1))
        cp "\${!j}" "$FAKE_GH_DIR/request-$n.json"
      fi
    done
    echo "oid-$n"
    ;;
  "api -X")
    case "$3" in
      POST)
        for arg in "$@"; do
          case "$arg" in ref=refs/heads/*) echo "\${arg#ref=refs/heads/}" >> "$refs" ;; esac
        done
        ;;
      DELETE)
        name="\${4#repos/*/git/refs/heads/}"
        grep -vx "$name" "$refs" > "$refs.tmp" || true
        mv "$refs.tmp" "$refs"
        ;;
      PATCH)
        name="\${4#repos/*/git/refs/heads/}"
        grep -qx "$name" "$refs" || exit 22
        ;;
    esac
    ;;
  "api repos/"*)
    grep -qx "\${2#repos/*/git/ref/heads/}" "$refs"
    ;;
  "pr list")
    [ -z "\${FAKE_GH_PR:-}" ] || echo "$FAKE_GH_PR https://example.test/pr/$FAKE_GH_PR"
    ;;
  "pr create") echo "https://example.test/pr/42" ;;
  "pr edit" | "pr close") ;;
  *)
    echo "fake gh: unexpected call: $*" >&2
    exit 64
    ;;
esac
`;

export const isolatedGitEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
};
