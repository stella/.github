#!/usr/bin/env bash
# Ends downloads of one checkout attempt that take too long.
#
#   limit-attempt.sh <directory> <seconds>
#
# Every process of the attempt carries CHECKOUT_ATTEMPT=<directory> in its
# environment; no other process is touched. Only the program that talks to the
# server is ended: git then fails by itself and removes its locks, and the
# action clears its credentials, so the next attempt can use the same checkout
# directory. A partial pack may stay as a temporary file, which git ignores.
#
# Each download has its own time. At most two are ended, because the action
# repeats a failed fetch itself; a third runs without a limit.
#
# The script ends when the attempt's main process is gone, however it ended, or
# when the directory is removed. Where something it needs is missing it does
# nothing.
#
# The output holds fixed words and numbers only: never an argument, a URL or a
# header of a process.
set -u

directory="$1"
limit="$2"
most=2
poll=$((limit < 2 ? 1 : 2))
report_every=15

if [[ ! -r /proc/self/environ || ! -r /proc/self/stat ]] ||
  ! printf 'a\0b\0' | grep -qzxF b 2>/dev/null; then
  echo "no limit: this system does not offer what it needs"
  exit 0
fi

# Prints the start time of a process, which tells it from a later process with
# the same number. The name in the second field may hold spaces.
start_time() {
  local line fields
  { IFS= read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1
  read -ra fields <<< "${line##*) }"
  echo "${fields[19]}"
}

is_marked() {
  grep -qzxF -- "CHECKOUT_ATTEMPT=$directory" "/proc/$1/environ" 2>/dev/null
}

# What a helper receives it writes on to git, so its written bytes tell a slow
# transfer from a silent one.
bytes_of() {
  local key value
  while read -r key value; do
    if [[ "$key" == "wchar:" && "$value" =~ ^[0-9]+$ ]]; then
      echo "$value"
      return
    fi
  done 2>/dev/null < "/proc/$1/io"
  echo "unknown"
}

# Sets `main` to the attempt's oldest process once there is one, `downloads` to
# those that talk to a server and `command` to the git command they work for.
# A checkout that lacks files runs a fetch itself, so checkout wins.
inspect() {
  local file pid name word started oldest=""
  downloads=()
  command="git"
  while IFS= read -r file; do
    pid="${file#/proc/}"
    pid="${pid%/environ}"
    if [[ -z "$main" ]] && started="$(start_time "$pid")" &&
      [[ -z "$oldest" || "$started" -lt "${oldest#*:}" ]]; then
      oldest="$pid:$started"
    fi
    { IFS= read -r name < "/proc/$pid/comm"; } 2>/dev/null || continue
    case "$name" in
      git-remote-http* | git-lfs | ssh) downloads+=("$pid") ;;
      git)
        while IFS= read -r -d '' word; do
          case "$word" in
            checkout) command="git checkout" ;;
            fetch | submodule) [[ "$command" == "git checkout" ]] || command="git $word" ;;
            *) continue ;;
          esac
          break
        done 2>/dev/null < "/proc/$pid/cmdline"
        ;;
    esac
  done < <(grep -lzxF -- "CHECKOUT_ATTEMPT=$directory" /proc/[0-9]*/environ 2>/dev/null)
  main="${main:-$oldest}"
}

declare -A first_seen=() last_report=() ended=()
ended_count=0
main=""
SECONDS=0
while [[ -d "$directory" ]]; do
  inspect
  if [[ -z "$main" ]]; then
    ((SECONDS <= 60)) || break
  elif [[ "$(start_time "${main%:*}")" != "${main#*:}" ]]; then
    break
  fi
  for pid in ${downloads[@]+"${downloads[@]}"}; do
    started="$(start_time "$pid")" || continue
    key="$pid:$started"
    now=$SECONDS
    if [[ -z "${first_seen[$key]:-}" ]]; then
      first_seen[$key]=$now
      last_report[$key]=$now
    fi
    age=$((now - first_seen[$key]))
    if ((now - last_report[$key] >= report_every)); then
      last_report[$key]=$now
      echo "$command: download $pid runs for ${age}s, $(bytes_of "$pid") bytes"
    fi
    ((age >= limit)) || continue
    signal=KILL
    if [[ -z "${ended[$key]:-}" ]]; then
      ((ended_count < most)) || continue
      signal=TERM
    fi
    bytes="$(bytes_of "$pid")"
    if is_marked "$pid" && [[ "$(start_time "$pid")" == "$started" ]] &&
      kill -s "$signal" "$pid" 2>/dev/null; then
      [[ -n "${ended[$key]:-}" ]] || ended_count=$((ended_count + 1))
      ended[$key]=1
      echo "$command: ended download $pid after ${age}s and $bytes bytes, limit ${limit}s"
    fi
  done
  sleep "$poll"
done
