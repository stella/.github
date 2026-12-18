#!/usr/bin/env bash
# Run every tracked test file. A tracked file that looks like a test but has
# no runner below fails the run, so a new test file cannot go unrun.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# Capture the list first: a failing git inside a process substitution would
# go unnoticed and leave an empty, passing run.
listing="$(mktemp)"
trap 'rm -f "$listing"' EXIT
git ls-files -z -- '*.test.*' '*.spec.*' '*_test.*' 'test_*' '*/test_*' >"$listing"
if [ ! -s "$listing" ]; then
  echo "No tracked test files found" >&2
  exit 1
fi

node_tests=()
bun_tests=()
python_tests=()
unowned=()
while IFS= read -r -d '' file; do
  case "$file" in
    *.test.mjs) node_tests+=("$file") ;;
    *.test.ts) bun_tests+=("./$file") ;;
    *_test.py) python_tests+=("$file") ;;
    *) unowned+=("$file") ;;
  esac
done <"$listing"

if [ "${#unowned[@]}" -gt 0 ]; then
  printf 'No test runner owns %s\n' "${unowned[@]}" >&2
  exit 1
fi

if [ "${#node_tests[@]}" -gt 0 ]; then
  node --test "${node_tests[@]}"
fi
if [ "${#bun_tests[@]}" -gt 0 ]; then
  bun test "${bun_tests[@]}"
fi
for file in ${python_tests[@]+"${python_tests[@]}"}; do
  python3 "$file"
done
