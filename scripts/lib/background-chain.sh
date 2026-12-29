#!/usr/bin/env bash
# background-chain.sh -- start background programs one after another.
#
# This file is SOURCED, not executed. Load it with:
#   . scripts/lib/background-chain.sh
# Do not add global shell options (set -e, set -u) here.
#
# background_chain_start FIFO PROGRAM [ARGS...]
#   Creates FIFO and holds it open read-write on fd 3. Each program is started
#   through the words bg_priority_prefix prints, and is named by the basename
#   of its program path (names must be unique). A program reports on fd 3:
#     beat NAME  or  idle NAME   -- the next program starts
#   A wrapper writes, when the program exits:
#     done NAME STATUS
#   A program that reports done with no beat or idle is recorded as
#     silent NAME status=STATUS
#   in background-chain.state beside the FIFO, and the next program starts.
#   Returns after every program has reported done, then removes the FIFO.

. "$(dirname "${BASH_SOURCE[0]}")/bg-priority.sh"

_bc_launch() {
  local name="$1"
  shift
  local -a prefix=()
  read -ra prefix <<< "$(bg_priority_prefix)"
  (
    "${prefix[@]}" "$@"
    printf 'done %s %s\n' "$name" "$?" >&3
  ) &
}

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
  local state_file="$(dirname "$fifo")/background-chain.state"
  local -a progs=("$@") names=() signalled=() reported=()
  local total=$# s=1 nreported=0 k j line kind who st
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
            printf 'silent %s status=%s\n' "$who" "$st" >> "$state_file" ||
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
