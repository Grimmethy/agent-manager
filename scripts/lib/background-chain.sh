#!/usr/bin/env bash
# background-chain.sh -- start background programs one after another.
#
# This file is SOURCED, not executed. Load it with:
#   . scripts/lib/background-chain.sh
# Do not add global shell options (set -e, set -u) here: they would leak into
# the sourcing script.
#
# background_chain_start FIFO PROGRAM [PROGRAM...]
#   Creates FIFO (its directory must exist) and holds it open read-write on fd 3.
#   Each program is started through the words bg_priority_prefix prints, and is
#   named by the basename of its path, so names must be unique. Each program
#   inherits fd 3 and reports on it:
#     beat NAME   or   idle NAME   -- the next program is started
#   When a program exits, a wrapper writes on fd 3:
#     done NAME STATUS
#   A program that reports done without a beat or idle is recorded as
#     silent NAME status=STATUS
#   in background-chain.state, in the FIFO's directory, and the next program
#   starts. Returns 0 after every program has reported done, and removes the
#   FIFO. Returns 1 if no program is given or the FIFO cannot be created.

. "$(dirname "${BASH_SOURCE[0]}")/bg-priority.sh"

# _bc_launch NAME PROGRAM -- start PROGRAM in the background at background priority.
_bc_launch() {
  local name="$1" program="$2"
  local -a prefix=()
  read -ra prefix <<< "$(bg_priority_prefix)"
  (
    ${prefix[@]+"${prefix[@]}"} "$program"
    echo "done $name $?" >&3
  ) &
}

# _bc_start_next -- start program index s, then advance s.
# Uses the caller's locals s, total, names and progs (bash dynamic scope).
_bc_start_next() {
  if [ "$s" -lt "$total" ]; then
    _bc_launch "${names[s]}" "${progs[s]}"
  fi
  s=$((s + 1))
}

background_chain_start() {
  local fifo="$1"
  shift
  if [ "$#" -eq 0 ]; then
    echo "background_chain_start: no program given" >&2
    return 1
  fi
  if ! mkfifo "$fifo"; then
    echo "background_chain_start: cannot create FIFO $fifo" >&2
    return 1
  fi
  local state_file
  state_file="$(dirname "$fifo")/background-chain.state"
  local -a progs=("$@") names=() signalled=() reported=()
  local total=$# s=1 nreported=0 k j kind who st line
  for ((k = 0; k < total; k++)); do
    names[k]="$(basename "${progs[k]}")"
    signalled[k]=0
    reported[k]=0
  done

  exec 3<>"$fifo"
  _bc_launch "${names[0]}" "${progs[0]}"

  while [ "$nreported" -lt "$total" ]; do
    IFS= read -r -u 3 line || break
    read -r kind who st <<< "$line"
    j=-1
    for ((k = 0; k < total; k++)); do
      if [ "${names[k]}" = "$who" ]; then
        j=$k
        break
      fi
    done
    if [ "$j" -lt 0 ]; then
      continue
    fi
    case "$kind" in
      beat|idle)
        if [ "$j" -eq $((s - 1)) ] && [ "${signalled[j]}" = 0 ]; then
          signalled[j]=1
          _bc_start_next
        fi
        ;;
      done)
        if [ "${reported[j]}" = 0 ]; then
          reported[j]=1
          nreported=$((nreported + 1))
          if [ "$j" -eq $((s - 1)) ] && [ "${signalled[j]}" = 0 ]; then
            signalled[j]=1
            echo "silent $who status=$st" >> "$state_file" ||
              echo "background_chain_start: cannot write $state_file" >&2
            _bc_start_next
          fi
        fi
        ;;
    esac
  done
  exec 3>&-
  rm -f "$fifo"
  return 0
}
