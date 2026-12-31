#!/usr/bin/env bash
# A stored copy of a repository that a checkout can start from.
#
#   stored-copy.sh make <store>          downloads the copy
#   stored-copy.sh check <store>         fails when the copy cannot be read
#   stored-copy.sh adopt <store> <repo>  moves its packages into a checkout
#   stored-copy.sh discard <store> <repo>  removes both after a failed attempt
#
# A partial clone with full history asks for thousands of branches and then for
# each of tens of thousands of files by name. With a copy of a recent commit it
# asks only for what changed since. The checkout sees the copy through
# GIT_ALTERNATE_OBJECT_DIRECTORIES; its branches tell the server what is here.
#
# make reads SERVER_URL, REPOSITORY, REF and TOKEN.
set -euo pipefail

fetch() {
  git -c protocol.version=2 -c fetch.unpackLimit=1 -c gc.auto=0 -C "$1" \
    fetch -q --no-tags "${@:2}"
}

make() {
  local store="$1" url="$SERVER_URL/$REPOSITORY" header files
  # The token travels in the environment: an argument shows in the process list
  # and a config file would end up in the copy.
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')"
  export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="http.$SERVER_URL/.extraheader" GIT_CONFIG_VALUE_0="$header"
  git init -q --bare "$store"
  git -C "$store" remote add origin "$url"
  fetch "$store" --filter=blob:none origin "+$REF:refs/stored/tip" \
    '+refs/heads/*:refs/stored/heads/*' '+refs/tags/*:refs/tags/*'
  # The files of one commit come as one package from a repository of their own:
  # here the server would leave out what the history above already names.
  files="$(mktemp -d "$RUNNER_TEMP/checkout-files-XXXXXX")"
  git init -q --bare "$files"
  fetch "$files" --depth=1 "$url" "$REF"
  move_packages "$files" "$store/objects/pack"
  rm -rf "$files"
  git -C "$store" pack-refs --all
  check "$store"
}

# Every branch, and every file of the stored commit, is here. The packages'
# checksums and lengths are compared as Git opens them.
check() {
  local names missing
  export GIT_NO_LAZY_FETCH=1
  # A folder that cannot be read ends the listing early; pipefail passes that on.
  names="$(
    git -C "$1" for-each-ref --format='%(objectname)' &&
    git -C "$1" ls-tree -r refs/stored/tip | awk '$2 == "blob" { print $3 }'
  )"
  missing="$(git -C "$1" cat-file --batch-check --buffer <<< "$names" |
    awk '$2 == "missing" { count++ } END { print count + 0 }')"
  if [[ "$missing" != 0 ]]; then
    echo "The stored copy lacks $missing objects" >&2
    return 1
  fi
}

# Git reads a package only once its index is there, so the index moves last.
move_packages() {
  local file
  for file in "$1"/objects/pack/pack-*; do
    [[ "$file" == *.idx || ! -e "$file" ]] || mv -f "$file" "$2/"
  done
  for file in "$1"/objects/pack/pack-*.idx; do
    [[ ! -e "$file" ]] || mv -f "$file" "$2/"
  done
}

adopt() {
  local objects
  objects="$(git -c safe.directory="$2" -C "$2" rev-parse --absolute-git-dir)/objects"
  mkdir -p "$objects/pack"
  move_packages "$1" "$objects/pack"
  # The directory stays: the checkout's own clean-up at the end of the job still
  # has it in its environment.
}

# The repository refers to objects that only the copy holds, so it goes too:
# actions/checkout then starts from an empty directory.
discard() {
  rm -rf "$1" "$2/.git"
}

case "$1" in
  make) make "$2" ;;
  check) check "$2" ;;
  adopt) adopt "$2" "$3" ;;
  discard) discard "$2" "$3" ;;
  *) exit 2 ;;
esac
