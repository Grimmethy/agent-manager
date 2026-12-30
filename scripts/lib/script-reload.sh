# shellcheck shell=bash
# Has a script this daemon loaded changed on disk? Bash keeps the functions it read at start, so a merged change is not in use until the daemon starts again.
LOADED_SCRIPTS=()
LOADED_STAMP=''

remember_loaded_scripts() { LOADED_SCRIPTS=("$@"); LOADED_STAMP="$(cksum "$@" 2>/dev/null)"; }

# True when one of them differs now AND every one of them is readable and parses: a half-written checkout or a broken script must not take the daemon down.
loaded_scripts_changed() {
  local f
  [[ -n "$LOADED_STAMP" && "$(cksum "${LOADED_SCRIPTS[@]}" 2>/dev/null)" != "$LOADED_STAMP" ]] || return 1
  for f in "${LOADED_SCRIPTS[@]}"; do [[ -r "$f" ]] && bash -n "$f" 2>/dev/null || return 1; done
}
