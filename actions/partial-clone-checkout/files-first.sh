#!/usr/bin/env bash
# Downloads the files of one commit as a single package before a checkout.
#
#   files-first.sh fetch                 prints "store=<directory>" on success
#   files-first.sh adopt <store> <repo>  moves the package into the checkout
#
# A partial clone with full history asks for the files it writes by name, tens
# of thousands of them, and the server collects them one by one. The package of
# one commit is something it keeps ready. The checkout sees it through
# GIT_ALTERNATE_OBJECT_DIRECTORIES and then has no file left to ask for.
#
# This is a head start and nothing else. When the download fails or takes too
# long the checkout runs as it would have without it.
#
# fetch reads SERVER_URL, REPOSITORY, REF, TOKEN and LIMIT_SECONDS.
set -euo pipefail

fetch() {
  local store header
  store="$(mktemp -d "$RUNNER_TEMP/checkout-files-XXXXXX")"
  git init -q --bare "$store"
  # The token travels in the environment: an argument shows in the process list
  # and a config file stays on the disk.
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')"
  if GIT_CONFIG_COUNT=2 \
    GIT_CONFIG_KEY_0="http.$SERVER_URL/.extraheader" GIT_CONFIG_VALUE_0="$header" \
    GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0 \
    GIT_TERMINAL_PROMPT=0 \
    timeout --kill-after=5 "$LIMIT_SECONDS" \
    git -c protocol.version=2 -c fetch.unpackLimit=1 -C "$store" fetch -q --no-tags --depth=1 \
    "$SERVER_URL/$REPOSITORY" "$REF" >&2; then
    echo "store=$store"
    return
  fi
  echo "The files were not downloaded ahead; the checkout asks for them itself" >&2
  rm -rf "$store"
}

# Git reads a package only once its index is there, so the index moves last.
adopt() {
  local store="$1" packs target name
  target="$(git -c safe.directory="$2" -C "$2" rev-parse --absolute-git-dir)/objects/pack"
  packs="$store/objects/pack"
  mkdir -p "$target"
  for name in "$packs"/pack-*; do
    [[ "$name" == *.idx || ! -e "$name" ]] || mv "$name" "$target/"
  done
  for name in "$packs"/pack-*.idx; do
    [[ ! -e "$name" ]] || mv "$name" "$target/"
  done
  # The directory stays: the checkout's own clean-up at the end of the job still
  # has it in its environment.
}

case "$1" in
  fetch) fetch ;;
  adopt) adopt "$2" "$3" ;;
  *) exit 2 ;;
esac
