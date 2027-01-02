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
#   Each program is started at background priority (bg_priority_prefix, from
#   bg-priority.sh) and is named by the basename of its path, so names must be
#   unique. Each program inherits fd 3 and reports on it with one line:
#     beat NAME   or   idle NAME   -- the next program is started now
#   When a program exits, the chain writes on fd 3:
#     done NAME STATUS
#   A program that exits with no beat or idle is recorded as
#     silent NAME status=STATUS
#   in background-chain.state, beside the FIFO, and the next program is started.
#   Returns 0 once every program has finished, and removes the FIFO.
#   Returns 1 if no program is given or the FIFO cannot be created.

. "$(dirname "${BASH_SOURCE[0]}")/bg-priority.sh"

# _bc_launch NAME PROGRAM [ARGS...] -- start one program in the background.
_bc_launch() {
  local name="$1"
  shift
  local -a prefix=()
  read -ra prefix <<< "$(bg_priority_prefix)"
  (
    ${prefix[@]+"${prefix[@]}"} "$@"
    echo "done $name $?" >&3
  ) &
}

# _bc_start_next -- start the next unstarted program, if any.
# Uses the caller's locals started, total, names and progs (bash dynamic scope).
_bc_start_next() {
  if [ "$started" -lt "$total" ]; then
    _bc_launch "${names[started]}" "${progs[started]}"
    started=$((started + 1))
  fi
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
  local -a progs=("$@") names=() advanced=() finished=()
  local total=$# started=0 nfinished=0 k j kind who st line
  for ((k = 0; k < total; k++)); do
    names[k]="$(basename "${progs[k]}")"
    advanced[k]=0
    finished[k]=0
  done

  exec 3<>"$fifo"
  _bc_start_next

  while [ "$nfinished" -lt "$total" ]; do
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
        if [ "$j" -eq $((started - 1)) ] && [ "${advanced[j]}" = 0 ]; then
          advanced[j]=1
          _bc_start_next
        fi
        ;;
      done)
        if [ "${finished[j]}" = 0 ]; then
          finished[j]=1
          nfinished=$((nfinished + 1))
          if [ "$j" -eq $((started - 1)) ] && [ "${advanced[j]}" = 0 ]; then
            advanced[j]=1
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
