# Loaded in the current interactive shell only. The two hook bodies are parsed
# by their respective shells so a POSIX shell can still read the bootstrap.
if [ -z "${__farink_commands-}" ]; then
  __farink_mark() { printf '\033]777;Farink;%s\007' "$1"; }
  __farink_location() {
    local branch=
    case "$PWD" in *[[:cntrl:]]*) return;; esac
    printf '\033]778;FarinkPwd;%s\007' "$PWD"
    branch=$(command git symbolic-ref --short HEAD 2>/dev/null) || branch=''
    printf '\033]778;FarinkGit;%s\007' "$branch"
  }
  __farink_begin() {
    local encoded=
    if [ -n "$1" ]; then
      encoded=$(printf '%.4096s' "$1" | command base64 2>/dev/null | command tr -d '\r\n')
    fi
    __farink_mark "C;$encoded"
  }
  if [ -n "${BASH_VERSION-}" ] && { [ "${BASH_VERSINFO[0]}" -gt 4 ] ||
      { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -ge 4 ]; }; }; then
    eval '__farink_history() { HISTTIMEFORMAT= builtin history 1; }
__farink_bash_begin() {
  local entry=$(__farink_history) line=
  if [[ $entry != "${__farink_previous-}" && $entry =~ ^[[:blank:]]*[0-9]+[*[:blank:]][[:blank:]](.*)$ ]]; then
    line=${BASH_REMATCH[1]}
  fi
  __farink_begin "$line"
}
__farink_bash_prompt() {
  local status=$?
  __farink_mark "D;$status"
  __farink_location
  return "$status"
}
__farink_bash_snapshot() {
  local status=$?
  __farink_previous=$(__farink_history)
  return "$status"
}
case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in
  "declare -a"*) PROMPT_COMMAND=(__farink_bash_prompt "${PROMPT_COMMAND[@]}" __farink_bash_snapshot) ;;
  *) PROMPT_COMMAND=$(printf "%s\n" __farink_bash_prompt "${PROMPT_COMMAND-}" __farink_bash_snapshot) ;;
esac
PS0="${PS0-}"'\''$(__farink_bash_begin)'\''' && __farink_commands=1
  elif [ -n "${ZSH_VERSION-}" ]; then
    eval '__farink_zsh_begin() {
  # Respect the same leading-space convention as HIST_IGNORE_SPACE.
  if [[ -o HIST_IGNORE_SPACE && $1 == " "* ]]; then __farink_begin ""; else __farink_begin "$1"; fi
}
__farink_zsh_prompt() { __farink_mark "D;$?"; __farink_location; }
preexec_functions=(__farink_zsh_begin "${preexec_functions[@]}")
precmd_functions=(__farink_zsh_prompt "${precmd_functions[@]}")' && __farink_commands=1
  fi
  if [ "${__farink_commands-}" = 1 ]; then __farink_mark R; fi
fi
