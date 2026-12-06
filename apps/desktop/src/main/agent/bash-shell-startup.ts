/*!
Adapted from the Bash prompt integration at 17fb16cbe82.
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
export const bashStartup = `if [[ -r "$HOME/.bashrc" ]]; then
  builtin source -- "$HOME/.bashrc"
fi
__hetu_osc133_cwd_report() {
  if [[ -n "\${MSYSTEM:-}" && -z "\${WSL_DISTRO_NAME:-}" ]]; then
    # Virtual MSYS mounts need a native path probe; never publish them as Windows root folders.
    case "$PWD" in /[A-Za-z]|/[A-Za-z]/*|//*) ;; *) return 0 ;; esac
  fi
  if [[ "$PWD" != "\${__hetu_cwd_reported-}" ]]; then
    __hetu_cwd_reported=$PWD
    local LC_ALL=C __hetu_e= __hetu_c __hetu_i
    for (( __hetu_i = 0; __hetu_i < \${#PWD}; __hetu_i++ )); do
      __hetu_c=\${PWD:__hetu_i:1}
      case $__hetu_c in
        [A-Za-z0-9/._~-]) __hetu_e+=$__hetu_c ;;
        *) builtin printf -v __hetu_c '%d' "'$__hetu_c"; builtin printf -v __hetu_c '%%%02X' $(( __hetu_c & 255 )); __hetu_e+=$__hetu_c ;;
      esac
    done
    if [[ -n "\${MSYSTEM:-}" && -z "\${WSL_DISTRO_NAME:-}" && "$__hetu_e" != //* ]]; then
      __hetu_e="/\${__hetu_e:1:1}:/\${__hetu_e:3}"
    fi
    __hetu_cwd_encoded=$__hetu_e
  fi
  builtin printf '\\033]7;file://localhost%s\\007' "\${__hetu_cwd_encoded-}"
}
# OSC 133 C/D clears agent status after interrupted CLIs exit without sending Stop/SessionEnd hooks.
__hetu_initializing_wrapper=1
__hetu_osc133_precmd() {
  local exit_code=$?
  __hetu_in_prompt_command=1
  __hetu_osc133_cwd_report
  if [[ -n "\${__hetu_in_command:-}" ]]; then
    printf "\\033]133;D;%s\\007" "$exit_code"
    unset __hetu_in_command
  fi
  printf "\\033]133;A\\007"
  return "$exit_code"
}
__hetu_osc133_prompt_done() {
  # functrace runs DEBUG inside the adoption helpers; keep the prompt flag set so they cannot emit C.
  __hetu_adopt_outer_debug_trap
  unset __hetu_in_prompt_command
  trap '__hetu_osc133_preexec' DEBUG
}
__hetu_osc133_preexec() {
  if [[ -n "\${__hetu_prompt_status_capture_command:-}" && "$BASH_COMMAND" == "$__hetu_prompt_status_capture_command" ]]; then
    unset __hetu_initial_prompt
    __hetu_in_legacy_prompt_wrapper=1
    return 0
  fi
  if [[ -n "\${__hetu_initializing_wrapper:-}\${__hetu_in_debug_capture:-}\${__hetu_initial_prompt:-}\${__hetu_in_prompt_dispatch:-}\${__hetu_in_legacy_prompt_wrapper:-}\${__hetu_in_prompt_command:-}" ]]; then
    [[ -z "\${__hetu_initializing_wrapper:-}\${__hetu_in_debug_capture:-}" ]] || return 0
    if [[ -n "\${__hetu_initial_prompt:-}" && "$BASH_COMMAND" == "__hetu_osc133_precmd" ]]; then
      unset __hetu_initial_prompt; return 0
    fi
    if [[ -n "\${__hetu_in_prompt_dispatch:-}" ]]; then
      [[ -n "\${__hetu_dispatching_user_prompt_command:-}" ]] || return 0
      if [[ "\${FUNCNAME[1]:-}" == "__hetu_run_prompt_command_array" ]]; then
        case "$BASH_COMMAND" in
          '(( __hetu_exit_code == 0 ))'|'__hetu_restore_prompt_status "$__hetu_exit_code"'|'eval "$__hetu_prompt_part"'|'eval "$__hetu_final_prompt_command"'|__hetu_dispatching_user_prompt_command=*|__hetu_osc133_precmd|__hetu_osc133_prompt_done|__hetu_prompt_mark) return 0 ;;
        esac
      fi
    elif [[ "\${FUNCNAME[1]:-}" == "__hetu_run_prompt_command_array" || "$BASH_COMMAND" == "__hetu_run_prompt_command_array" ]]; then
      return 0
    fi
    [[ -z "\${__hetu_in_legacy_prompt_wrapper:-}" || -n "\${__hetu_dispatching_user_prompt_command:-}" ]] || return 0
    if [[ -n "\${__hetu_in_prompt_command:-}" && "$BASH_COMMAND" == "__hetu_in_debug_capture=1" ]]; then
      return 0
    fi
  fi
  case "\${FUNCNAME[1]:-}" in __hetu_osc133_*|__hetu_prompt_mark|__hetu_restore_prompt_status) return 0 ;; esac
  case "$BASH_COMMAND" in __hetu_osc133_precmd|__hetu_osc133_prompt_done|__hetu_prompt_mark) return 0 ;; esac
  __hetu_run_user_debug_trap
  [[ -z "\${__hetu_in_prompt_command:-}" ]] || return 0
  [[ -z "\${__hetu_in_command:-}" ]] || return 0
  # functrace subshells (e.g. PS0 $(...)) inherit this trap but cannot set __hetu_in_command here.
  (( BASH_SUBSHELL == 0 )) || return 0
  # DEBUG runs per simple command; chained traps may reenter for the same foreground command.
  printf "\\033]133;C\\007"
  __hetu_in_command=1
}
# Finish bash-preexec's deferred install now; composing PROMPT_COMMAND would strand its install string.
# Not under function tracing: there Hetu's chained DEBUG trap fires preexec during prompt hooks, pairing the wrong command.
# Not for a multi-element PROMPT_COMMAND before bash 5.1: the install rewrites only element 0, so preexec reports the later elements.
if [[ -n "\${__bp_install_string:-}" && -z "\${__bp_enable_subshells:-}" && ! -o functrace && "\${PROMPT_COMMAND[*]:-}" == *"$__bp_install_string"* ]] &&
  ! shopt -q extdebug &&
  { [[ "\${!PROMPT_COMMAND[*]}" == 0 ]] || (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); }; then
  # Its recursion guards skip the install's precmd run (the first prompt runs it) and keep this rcfile out of preexec.
  __bp_inside_precmd=1 __bp_inside_preexec=1
  eval "$__bp_install_string"
  __bp_preexec_interactive_mode=""
  __bp_inside_precmd=0 __bp_inside_preexec=0
fi
__hetu_normalize_prompt_command_part() {
  local __hetu_value="$1" __hetu_output_name="$2" __hetu_character __hetu_chunk
  local __hetu_value_length=\${#1} __hetu_suffix_length=0 __hetu_backslash_length=0
  local __hetu_output_length __hetu_scan_start
  while (( __hetu_value_length - __hetu_suffix_length >= 1024 )); do
    __hetu_scan_start=$(( __hetu_value_length - __hetu_suffix_length - 1024 ))
    __hetu_chunk="\${__hetu_value:__hetu_scan_start:1024}"
    case "$__hetu_chunk" in
      *[!$' \\t\\n;']*) break ;;
      *) __hetu_suffix_length=$(( __hetu_suffix_length + 1024 )) ;;
    esac
  done
  while (( __hetu_suffix_length < __hetu_value_length )); do
    __hetu_character="\${__hetu_value: -__hetu_suffix_length - 1:1}"
    case "$__hetu_character" in
      ' '|$'\\t'|$'\\n'|';') __hetu_suffix_length=$(( __hetu_suffix_length + 1 )) ;;
      *) break ;;
    esac
  done
  __hetu_output_length=$(( \${#__hetu_value} - __hetu_suffix_length ))
  while (( __hetu_output_length - __hetu_backslash_length >= 1024 )); do
    __hetu_scan_start=$(( __hetu_output_length - __hetu_backslash_length - 1024 ))
    __hetu_chunk="\${__hetu_value:__hetu_scan_start:1024}"
    case "$__hetu_chunk" in
      *[!\\\\]*) break ;;
      *) __hetu_backslash_length=$(( __hetu_backslash_length + 1024 )) ;;
    esac
  done
  while (( __hetu_backslash_length < __hetu_output_length )); do
    __hetu_character="\${__hetu_value:__hetu_output_length - __hetu_backslash_length - 1:1}"
    [[ "$__hetu_character" == '\\' ]] || break
    __hetu_backslash_length=$(( __hetu_backslash_length + 1 ))
  done
  # Preserve the first separator when an odd backslash run escapes it.
  if (( __hetu_suffix_length > 0 && __hetu_backslash_length % 2 == 1 )); then
    __hetu_suffix_length=$(( __hetu_suffix_length - 1 ))
    __hetu_backslash_length=0
  fi
  __hetu_output_length=$(( \${#__hetu_value} - __hetu_suffix_length ))
  __hetu_value="\${__hetu_value:0:__hetu_output_length}"
  # Bash 4.4-5.0 scalar prompt evaluation preserves an odd terminal backslash.
  if (( __hetu_suffix_length == 0 && ((BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] == 0)) && __hetu_backslash_length % 2 == 1 )); then
    __hetu_value="$__hetu_value\\\\"
  fi
  printf -v "$__hetu_output_name" '%s' "$__hetu_value"
}
__hetu_restore_prompt_status() {
  return "$1"
}
__hetu_update_user_debug_trap() {
  local __hetu_debug_trap_spec="$1" __hetu_unchanged_debug_trap_spec="$2"
  local __hetu_debug_trap_command
  [[ "$__hetu_debug_trap_spec" != "$__hetu_unchanged_debug_trap_spec" ]] || return 0
  [[ "$__hetu_debug_trap_spec" != "trap -- '__hetu_osc133_preexec' DEBUG" ]] || return 0
  if [[ -z "$__hetu_debug_trap_spec" ]]; then
    __hetu_user_debug_trap=""
    unset __hetu_chained_debug_trap
    return 0
  fi
  __hetu_debug_trap_command="\${__hetu_debug_trap_spec#trap -- }"
  __hetu_debug_trap_command="\${__hetu_debug_trap_command% DEBUG}"
  eval "__hetu_user_debug_trap=$__hetu_debug_trap_command"
  unset __hetu_chained_debug_trap
}
__hetu_run_user_debug_trap() {
  if [[ -n "\${__hetu_user_debug_trap:-}" ]]; then
    eval "$__hetu_user_debug_trap" || true
  fi
}
__hetu_adopt_outer_debug_trap() {
  local __hetu_debug_trap_spec="\${__hetu_outer_debug_trap_spec:-}"
  unset __hetu_outer_debug_trap_spec
  __hetu_update_user_debug_trap "$__hetu_debug_trap_spec" "trap -- '__hetu_osc133_preexec' DEBUG"
}
__hetu_run_prompt_command_array() {
  local __hetu_exit_code="\${__hetu_prompt_status:-$?}" __hetu_prompt_part __hetu_prompt_index __hetu_user_count
  local __hetu_suffix_part
  local __hetu_final_prompt_command
  local __hetu_in_prompt_dispatch=1 __hetu_dispatching_user_prompt_command=""
  unset __hetu_prompt_status
  __hetu_adopt_outer_debug_trap
  trap '__hetu_osc133_preexec' DEBUG
  for __hetu_prompt_part in "\${__hetu_prompt_command_prefix[@]+"\${__hetu_prompt_command_prefix[@]}"}"; do
    if (( __hetu_exit_code == 0 )); then
      eval "$__hetu_prompt_part"
    else
      __hetu_restore_prompt_status "$__hetu_exit_code" || eval "$__hetu_prompt_part"
    fi
  done
  __hetu_user_count=0
  for __hetu_prompt_part in "\${__hetu_prompt_command_array[@]+"\${__hetu_prompt_command_array[@]}"}"; do
    __hetu_user_count=$(( __hetu_user_count + 1 ))
  done
  for (( __hetu_prompt_index = 0; __hetu_prompt_index + 1 < __hetu_user_count; __hetu_prompt_index++ )); do
    __hetu_prompt_part="\${__hetu_prompt_command_array[__hetu_prompt_index]}"
    __hetu_dispatching_user_prompt_command=1
    if (( __hetu_exit_code == 0 )); then
      eval "$__hetu_prompt_part"
    else
      __hetu_restore_prompt_status "$__hetu_exit_code" || eval "$__hetu_prompt_part"
    fi
    __hetu_dispatching_user_prompt_command=""
  done
  if (( __hetu_user_count > 0 )); then
    __hetu_prompt_part="\${__hetu_prompt_command_array[__hetu_user_count - 1]}"
    # Why: keep the final user hook and Hetu suffixes in one status-preserving eval.
    __hetu_final_prompt_command='eval "$__hetu_prompt_part"'
    for __hetu_suffix_part in "\${__hetu_prompt_command_suffix[@]+"\${__hetu_prompt_command_suffix[@]}"}"; do
      __hetu_final_prompt_command+=$'\\n'"$__hetu_suffix_part"
    done
    __hetu_dispatching_user_prompt_command=1
    if (( __hetu_exit_code == 0 )); then
      eval "$__hetu_final_prompt_command"
    else
      __hetu_restore_prompt_status "$__hetu_exit_code" || eval "$__hetu_final_prompt_command"
    fi
    __hetu_dispatching_user_prompt_command=""
  else
    for __hetu_prompt_part in "\${__hetu_prompt_command_suffix[@]+"\${__hetu_prompt_command_suffix[@]}"}"; do
      if (( __hetu_exit_code == 0 )); then
        eval "$__hetu_prompt_part"
      else
        __hetu_restore_prompt_status "$__hetu_exit_code" || eval "$__hetu_prompt_part"
      fi
    done
  fi
  return "$__hetu_exit_code"
}
__hetu_finish_legacy_prompt_dispatch() {
  local __hetu_suffix_part
  if [[ -n "\${__hetu_in_prompt_command:-}" ]]; then
    for __hetu_suffix_part in "\${__hetu_prompt_command_suffix[@]+"\${__hetu_prompt_command_suffix[@]}"}"; do
      eval "$__hetu_suffix_part"
    done
  fi
}
__hetu_normalize_prompt_command() {
  [[ -z "\${__hetu_prompt_command_normalized:-}" ]] || return 0
  local __hetu_prompt_part
  local -a __hetu_normalized=()
  for __hetu_prompt_part in "\${PROMPT_COMMAND[@]+"\${PROMPT_COMMAND[@]}"}"; do
    __hetu_normalize_prompt_command_part "$__hetu_prompt_part" __hetu_prompt_part
    [[ -n "$__hetu_prompt_part" ]] && __hetu_normalized+=("$__hetu_prompt_part")
  done
  __hetu_prompt_command_normalized=1
  if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    PROMPT_COMMAND=("\${__hetu_normalized[@]+"\${__hetu_normalized[@]}"}")
  else
    __hetu_prompt_command_array=("\${__hetu_normalized[@]+"\${__hetu_normalized[@]}"}")
    __hetu_prompt_command_prefix=()
    __hetu_prompt_command_suffix=()
    unset PROMPT_COMMAND
    # Why: PID scope distinguishes legacy prompt dispatch from ordinary user command text.
    __hetu_prompt_status_variable="__hetu_prompt_status_$$"
    __hetu_prompt_status_capture_command="$__hetu_prompt_status_variable=\\$?"
    __hetu_prompt_status_value="\\\${$__hetu_prompt_status_variable}"
    # Why: a changed DEBUG trap misses the capture command, and bash <= 4.3 reverts traps set in functions.
    PROMPT_COMMAND="$__hetu_prompt_status_capture_command; __hetu_in_legacy_prompt_wrapper=1; __hetu_prompt_status=$__hetu_prompt_status_value"'; __hetu_prompt_had_functrace=""; if [[ -o functrace ]]; then __hetu_prompt_had_functrace=1; set +T; fi; __hetu_outer_debug_trap_spec="$(trap -p DEBUG)"; [[ -z "$__hetu_prompt_had_functrace" ]] || set -T; unset __hetu_prompt_had_functrace; __hetu_run_prompt_command_array; __hetu_finish_legacy_prompt_dispatch; trap __hetu_osc133_preexec DEBUG; unset __hetu_in_legacy_prompt_wrapper'
  fi
}
__hetu_prepend_prompt_command() {
  local command="$1"
  __hetu_normalize_prompt_command
  if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    PROMPT_COMMAND=("$command" "\${PROMPT_COMMAND[@]+"\${PROMPT_COMMAND[@]}"}")
  else
    __hetu_prompt_command_prefix=("$command" "\${__hetu_prompt_command_prefix[@]+"\${__hetu_prompt_command_prefix[@]}"}")
  fi
}
__hetu_append_prompt_command() {
  local command="$1"
  __hetu_normalize_prompt_command
  if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    PROMPT_COMMAND+=("$command")
  else
    __hetu_prompt_command_suffix+=("$command")
  fi
}
__hetu_prepend_prompt_command "__hetu_osc133_precmd"
__hetu_append_prompt_command '__hetu_in_debug_capture=1; __hetu_prompt_had_functrace=""; if [[ -o functrace ]]; then __hetu_prompt_had_functrace=1; set +T; fi; __hetu_outer_debug_trap_spec="$(trap -p DEBUG)"; [[ -z "$__hetu_prompt_had_functrace" ]] || set -T; unset __hetu_prompt_had_functrace __hetu_in_debug_capture'
__hetu_append_prompt_command "__hetu_osc133_prompt_done"
__hetu_had_functrace=""
[[ -o functrace ]] && __hetu_had_functrace=1
set +T
__hetu_debug_trap_spec="$(trap -p DEBUG)"
[[ -z "$__hetu_had_functrace" ]] || set -T
if [[ -n "$__hetu_debug_trap_spec" && "$__hetu_debug_trap_spec" != "trap -- '__hetu_osc133_preexec' DEBUG" ]]; then
  __hetu_debug_trap_command="\${__hetu_debug_trap_spec#trap -- }"
  __hetu_debug_trap_command="\${__hetu_debug_trap_command% DEBUG}"
  eval "__hetu_user_debug_trap=$__hetu_debug_trap_command"
fi
unset __hetu_debug_trap_spec __hetu_debug_trap_command __hetu_had_functrace
unset -f __hetu_normalize_prompt_command_part __hetu_normalize_prompt_command __hetu_prepend_prompt_command __hetu_append_prompt_command
unset __hetu_prompt_command_normalized
# Arm DEBUG after wrapper setup to avoid fake foreground C/D events before the first prompt.
__hetu_initial_prompt=1
trap '__hetu_osc133_preexec' DEBUG
unset __hetu_initializing_wrapper
`;
