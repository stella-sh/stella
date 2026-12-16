/**
 * Agent shells (bash, zsh) have the Drive files a command is about to read downloaded first. A DEBUG trap sees each
 * simple command as it is about to run, inside loops, functions and substitutions, and expands its words as the shell
 * itself will: quotes, spaces, wildcards and variables are already real paths, and hiding errors changes nothing.
 *
 * The expansion happens in a subshell, so it can't change the command's variables or status. Words that would run a
 * command (`$(…)`) are expanded only when everything in them just looks (ls, find, head, …), never when it could act
 * twice; commands that need no file's bytes (ls, mv, rm) are left alone, as is any command that names nothing in Drive.
 */
export const driveShellHook = (): string => String.raw`# Stella: downloads the Drive files kept online only that a command is about to read.
if [ -n "${"$"}{ZSH_VERSION:-}${"$"}{BASH_VERSION:-}" ] && [ -n "${"$"}{STELLA_DRIVE:-}" ]; then
__stella_arith='$(('
# The commands inside $(...) and backticks only look at things.
__stella_drive_looks() {
  case "$1" in *'$('*) __sdr=${"$"}{1#*'$('} ;; *'` + "`" + String.raw`'*) __sdr=${"$"}{1#*'` + "`" + String.raw`'} ;; *) return 1 ;; esac
  case "$1" in *' -delete'*|*' -exec'*|*' -ok'*|*' -i'*|*'>'*'('*) return 1 ;; esac
  printf '%s\n' "$__sdr" | sed -e 's/2> *\/dev\/null//g' -e 's/2>&1//g' -e 's/)/\
#/g' -e 's/[` + "`" + String.raw`|;&(]/\
/g' | (
    while read -r __sdw __sdrest; do
      case "$__sdw" in
        ''|'#'*|'$'|'"') ;;
        *'>'*) exit 1 ;;
        ls|find|echo|printf|basename|dirname|head|tail|sort|grep|egrep|fgrep|sed|cut|tr|uniq|wc|date|pwd|realpath|readlink|seq|cat|stat|fd|rg) ;;
        *) exit 1 ;;
      esac
      case "$__sdrest" in *'>'*) exit 1 ;; esac
    done
    exit 0
  )
}
__stella_drive_ask() {
  __sdn=
  __sdc=
  for __sdw in "$@"; do
    if [ -z "$__sdc" ]; then
      case "$__sdw" in
        [A-Za-z_]*=*|sudo|time|command|builtin|exec|nice|nohup|env) continue ;;
        # These need names, sizes and times, not bytes.
        ls|*/ls|stat|du|rm|mv|rmdir|mkdir|touch|test|\[|\[\[|realpath|readlink|basename|dirname|echo|printf|cd|pwd|chmod|chown|ln|tree|df|which|type|true|false|read|kill|wait|sleep|export|local|return|exit|set|unset|shift|eval|source|.) return 0 ;;
        find|*/find) case " $* " in *' -exec'*|*' -ok'*) ;; *) return 0 ;; esac ;;
      esac
      __sdc=$__sdw
    fi
    for __sdp in "$__sdw" "${"$"}{__sdw#*=}" "${"$"}{__sdw#*@}" "${"$"}{__sdw##*:}"; do
      [ -n "$__sdp" ] || continue
      if [ -f "$__sdp" ]; then
        [ -r "$__sdp" ] || __sdn=1
      elif [ -d "$__sdp" ]; then
        case "$__sdp/" in
          "$STELLA_DRIVE"/*) __sdn=1 ;;
          /*) ;;
          *) case "$PWD/" in "$STELLA_DRIVE"/*) __sdn=1 ;; esac ;;
        esac
      fi
    done
    case "$__sdw" in
      *STELLA_DRIVE*|*.stella/drive*) __sdn=1 ;;
      *.py|*.js|*.mjs|*.cjs|*.ts|*.tsx|*.sh|*.bash|*.zsh|*.rb|*.pl|*.php)
        [ -f "$__sdw" ] && grep -q -e STELLA_DRIVE -e '\.stella/drive' "$__sdw" && __sdn=1 ;;
    esac
  done
  [ -n "$__sdn" ] || return 0
  __sdf=$(mktemp "$STELLA_DRIVE_OPEN_DIR/sXXXXXXXXXX") || return 0
  { printf 'shell\0%s' "$PWD"; printf '\0%s' "$__sdc"; __sds=
    for __sdw in "$@"; do
      if [ -z "$__sds" ]; then [ "$__sdw" = "$__sdc" ] && __sds=1; continue; fi
      printf '\0%s' "$__sdw"
    done; } > "$__sdf"
  mv "$__sdf" "$__sdf.req"
  __sdi=0
  while [ ! -e "$__sdf.ok" ]; do
    if [ -e "$__sdf.busy" ]; then
      [ -z "${"$"}{STELLA_RUNTIME_WORKER_PID:-}" ] || kill -0 "$STELLA_RUNTIME_WORKER_PID" || return 0
    else
      __sdi=$((__sdi + 1))
      if [ "$__sdi" -gt 100 ]; then rm -f "$__sdf.req"; return 0; fi
    fi
    sleep 0.05
  done
  sed -e 1d -e '/^$/d' "$__sdf.ok" >&3
  rm -f "$__sdf.ok"
}
# One simple command's text, expanded: redirections become plain words, so a file read with < counts too.
__stella_drive_words() {
  __sdt=$1
  case "${"$"}{__sdt//"$__stella_arith"/}" in *'$('*|*'` + "`" + String.raw`'*|*'<('*|*'>('*) __stella_drive_looks "$__sdt" || return 0 ;; esac
  eval "set -- $__sdt" || return 0
  __stella_drive_ask "$@"
}
if [ -n "${"$"}{ZSH_VERSION:-}" ]; then
# zsh hands over a whole list (a && b | c): its commands are taken one by one, with any cd or assignment before them done.
__stella_drive_list() {
  trap - DEBUG
  setopt null_glob no_err_exit no_err_return no_unset no_xtrace no_verbose no_monitor 2>/dev/null
  setopt unset 2>/dev/null
  local text=$1 seg= tok=
  local -a toks
  case "$text" in
    (for\ *|while\ *|until\ *)
      case "$text" in (*'done < '*) __stella_drive_words "cat ${"$"}{text##*done < }" ;; esac
      return 0 ;;
    (if\ *|case\ *|repeat\ *|select\ *|function\ *|\{*|\(*|\[\[*|*' () {'*) return 0 ;;
  esac
  text=${"$"}{text%%<<[!<]*}
  toks=("${"$"}{(@z)text}" ';')
  for tok in "${"$"}{toks[@]}"; do
    case "$tok" in
      ('|'|'||'|'&&'|';'|'&'|'|&'|'&|'|$'\n')
        case "$seg" in
          ('') ;;
          (cd\ *|pushd\ *) __stella_drive_safe_eval "$seg" || return 0 ;;
          (*) if __stella_drive_assigns "$seg"; then __stella_drive_safe_eval "$seg" || return 0; else __stella_drive_words "$seg"; fi ;;
        esac
        seg= ;;
      ([0-9]#'>&'*|'<<<'|[0-9]#[\<\>]|[0-9]#'>>'|'&>'|'&>>'|[0-9]#'>|'|'!') ;;
      (*) seg="${"$"}{seg:+$seg }$tok" ;;
    esac
  done
}
__stella_drive_assigns() {
  local w
  for w in "${"$"}{(@z)1}"; do
    case "$w" in (export|typeset|local|declare|readonly|-[a-zA-Z]|[A-Za-z_]*=*) ;; (*) return 1 ;; esac
  done
}
__stella_drive_safe_eval() {
  case "${"$"}{1//"$__stella_arith"/}" in (*'$('*|*'` + "`" + String.raw`'*|*'<('*|*'>('*) __stella_drive_looks "$1" || return 1 ;; esac
  eval "$1"
}
setopt no_debug_before_cmd 2>/dev/null; setopt debug_before_cmd 2>/dev/null
__stella_drive_debug() {
  case "$1" in
    (*[\$~*?\[]*|*[Dd]rive*|*.py*|*.js*|*.mjs*|*.cjs*|*.ts*|*.sh*|*.rb*|*.pl*|*'` + "`" + String.raw`'*) ;;
    (*) case "$PWD/" in ("$STELLA_DRIVE"/*) ;; (*) return 0 ;; esac ;;
  esac
  ( setopt extended_glob; __stella_drive_list "$1" ) 3>&2 </dev/null >/dev/null 2>/dev/null
  return 0
}
trap '__stella_drive_debug "$ZSH_DEBUG_CMD"' DEBUG
else
__stella_drive_list() {
  set +eux +f
  shopt -s nullglob
  __sdt=$1
  case "$__sdt" in 'for '*|'case '*|'select '*|'[['*|'(('*|'local '*|'declare '*|'export '*) return 0 ;; esac
  __sdt=${"$"}{__sdt%%<<[!<]*}
  for __sdo in ' 2>&1' ' 1>&2' ' >&2' '<<<' '&>>' '&>' '2>>' '>>' '2>' '1>' '>|' '>' '<'; do
    case "$__sdo" in ' '*) __sdt=${"$"}{__sdt//"$__sdo"/ } ;; *) __sdt=${"$"}{__sdt//" $__sdo "/ } ;; esac
  done
  __stella_drive_words "$__sdt"
}
__stella_drive_debug() {
  case "$1" in
    *[\$~*?\[]*|*[Dd]rive*|*.py*|*.js*|*.mjs*|*.cjs*|*.ts*|*.sh*|*.rb*|*.pl*|*'` + "`" + String.raw`'*) ;;
    *) case "$PWD/" in "$STELLA_DRIVE"/*) ;; *) return 0 ;; esac ;;
  esac
  # Off while the subshell starts, or it would inherit this trap and set it off again, without end.
  set +T
  ( __stella_drive_list "$1" ) 3>&2 </dev/null >/dev/null 2>/dev/null
  set -T
  return 0
}
set -T
trap '__stella_drive_debug "$BASH_COMMAND"' DEBUG
fi
fi
` + "";
