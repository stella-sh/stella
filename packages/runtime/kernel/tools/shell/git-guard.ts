import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TASK_ENDED_MARK } from "../../shared/task-processes.js";

/** Path of the shell file below, for the shells and hooks that source it. */
export const GIT_GUARD_ENV = "STELLA_GIT_GUARD";
/** Set (to 1) in front of one git command to run it in a shared worktree anyway. */
export const GIT_GUARD_OVERRIDE_ENV = "STELLA_SHARED_WORKTREE_OK";
/** Beside each worktree's own git files: one file per task that ran git there, holding that task's process ledger. */
const USERS_DIR = "stella-tasks";
const GUARD_FILE = "git-guard.sh";
/** How long a task's last git command in a worktree counts as using it. */
const USE_WINDOW_MINUTES = 720;

/**
 * A `git` shell function for agent shells (POSIX sh, bash and zsh), so one task can't wipe work other running tasks
 * have in the same worktree.
 *
 * Every git command a task runs notes the task in its worktree's git directory (`<git dir>/stella-tasks/<task>`,
 * holding the task's process ledger; a few `stat`s and one small write, no extra process). A command that throws
 * away the whole tree's changes (`checkout --ours .`, `checkout -f`, `restore .`, `reset --hard`, `clean -f` with no
 * paths, `stash` with no paths, `switch -f`, `merge/rebase/cherry-pick/revert/am --abort` or `--skip`,
 * `worktree remove -f`) is refused while another task ran git in that worktree within the last 12 hours and has not
 * ended since (Stella writes `<ledger>/ended` when a task finishes, fails or is stopped). The refusal says how to do
 * it safely; `STELLA_SHARED_WORKTREE_OK=1` in front of the command runs it anyway.
 */
export const gitGuardScript = (): string => `# Stella: keeps one task from wiping work other running tasks have in the same git worktree.
__stella_git_root() {
  __stella_git_wt=""
  __stella_git_dir=""
  __sgd=$1
  while :; do
    if [ -d "$__sgd/.git" ]; then
      __stella_git_wt=$__sgd
      __stella_git_dir=$__sgd/.git
      return 0
    fi
    if [ -f "$__sgd/.git" ]; then
      __sgl=""
      IFS= read -r __sgl < "$__sgd/.git" 2>/dev/null || :
      case "$__sgl" in gitdir:*) __sgl=\${__sgl#gitdir:}; __sgl=\${__sgl# } ;; *) return 1 ;; esac
      case "$__sgl" in /*) ;; *) __sgl=$__sgd/$__sgl ;; esac
      __stella_git_wt=$__sgd
      __stella_git_dir=$__sgl
      return 0
    fi
    case "$__sgd" in ""|/) return 1 ;; esac
    __sgd=\${__sgd%/*}
    [ -n "$__sgd" ] || __sgd=/
  done
}
__stella_git_wide() {
  case "$1" in .|./|:/|:/.|:/\*|'*'|':(top)'*|':!'*|':(exclude)'*) return 0 ;; esac
  return 1
}
__stella_git() {
  __sg_dir=$PWD
  __sg_want=""
  __sg_sub=""
  __sg_verb=""
  __sg_npath=0
  __sg_whole=0
  __sg_ddash=0
  __sg_force=0
  __sg_dry=0
  __sg_patch=0
  __sg_ours=0
  __sg_reset=0
  __sg_abort=0
  __sg_scan=0
  __sg_target=""
  __sg_wide=0
  __sg_abs=""
  for __sg_a in "$@"; do
    if [ -n "$__sg_want" ]; then
      if [ "$__sg_want" = C ]; then
        case "$__sg_a" in /*) __sg_dir=$__sg_a ;; *) __sg_dir=$__sg_dir/$__sg_a ;; esac
      fi
      __sg_want=""
      continue
    fi
    if [ -z "$__sg_sub" ]; then
      case "$__sg_a" in
        -C) __sg_want=C ;;
        -c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix) __sg_want=x ;;
        -*) ;;
        *) __sg_sub=$__sg_a ;;
      esac
      continue
    fi
    if [ "$__sg_ddash" = 1 ]; then
      __sg_npath=$((__sg_npath + 1))
      __stella_git_wide "$__sg_a" && __sg_wide=1
      case "$__sg_a" in /*) __sg_abs=$__sg_a ;; esac
      continue
    fi
    case "$__sg_a" in
      --) __sg_ddash=1 ;;
      --force|--discard-changes) __sg_force=1 ;;
      --dry-run|--interactive) __sg_dry=1 ;;
      --patch) __sg_patch=1 ;;
      --ours|--theirs) __sg_ours=1 ;;
      --hard|--merge) __sg_reset=1 ;;
      --abort|--skip) __sg_abort=1 ;;
      --message|--exclude|--source|--pathspec-from-file|--conflict) __sg_want=x ;;
      --*) ;;
      -m|-e|-s|-b|-B|-c|-C) __sg_want=x ;;
      -[!-]*)
        case "$__sg_a" in -*f*) __sg_force=1 ;; esac
        case "$__sg_a" in -*[ni]*) __sg_dry=1 ;; esac
        case "$__sg_a" in -*p*) __sg_patch=1 ;; esac
        ;;
      *)
        if [ "$__sg_sub" = stash ] || [ "$__sg_sub" = worktree ]; then
          if [ -z "$__sg_verb" ]; then __sg_verb=$__sg_a; continue; fi
          if [ "$__sg_sub" = worktree ] && [ -z "$__sg_target" ]; then __sg_target=$__sg_a; fi
        fi
        __sg_npath=$((__sg_npath + 1))
        __stella_git_wide "$__sg_a" && __sg_wide=1
        case "$__sg_a" in /*) __sg_abs=$__sg_a ;; esac
        ;;
    esac
  done
  __sg_bad=0
  case "$__sg_sub" in
    checkout|restore)
      if [ "$__sg_patch" = 0 ]; then
        [ "$__sg_sub" = checkout ] && [ "$__sg_force" = 1 ] && __sg_bad=1
        __sg_scan=1
      fi
      ;;
    reset) [ "$__sg_reset" = 1 ] && __sg_bad=1 ;;
    clean) [ "$__sg_force" = 1 ] && [ "$__sg_dry" = 0 ] && { [ "$__sg_npath" = 0 ] && __sg_bad=1; __sg_scan=1; } ;;
    stash)
      case "$__sg_verb" in
        ""|push|save) [ "$__sg_patch" = 0 ] && { [ "$__sg_npath" = 0 ] && __sg_bad=1; __sg_scan=1; } ;;
      esac
      ;;
    switch) [ "$__sg_force" = 1 ] && __sg_bad=1 ;;
    merge|rebase|cherry-pick|revert|am) [ "$__sg_abort" = 1 ] && __sg_bad=1 ;;
    worktree)
      if [ "$__sg_verb" = remove ] && [ "$__sg_force" = 1 ] && [ -n "$__sg_target" ]; then
        case "$__sg_target" in /*) __sg_dir=$__sg_target ;; *) __sg_dir=$__sg_dir/$__sg_target ;; esac
        __sg_bad=1
      fi
      ;;
  esac
  if __stella_git_root "$__sg_dir"; then
    if [ -n "\${STELLA_TASK_PROCESS_OWNER:-}" ]; then
      [ -d "$__stella_git_dir/${USERS_DIR}" ] || mkdir "$__stella_git_dir/${USERS_DIR}" 2>/dev/null || :
      { printf '%s\\n' "\${STELLA_TASK_PROCESS_LEDGER:-}" >| "$__stella_git_dir/${USERS_DIR}/$STELLA_TASK_PROCESS_OWNER"; } 2>/dev/null || :
    fi
    if [ "$__sg_scan" = 1 ] && [ "$__sg_bad" = 0 ]; then
      [ "$__sg_wide" = 1 ] && __sg_bad=1
      case "$__sg_abs" in "$__stella_git_wt"|"$__stella_git_wt/") __sg_bad=1 ;; esac
    fi
    if [ "$__sg_bad" = 1 ] && [ "\${${GIT_GUARD_OVERRIDE_ENV}:-}" != 1 ] && [ -d "$__stella_git_dir/${USERS_DIR}" ]; then
      __sg_users=$(find "$__stella_git_dir/${USERS_DIR}" -type f -mmin -${USE_WINDOW_MINUTES} 2>/dev/null | while IFS= read -r __sgf; do
        __sgo=\${__sgf##*/}
        [ "$__sgo" = "\${STELLA_TASK_PROCESS_OWNER:-}" ] && continue
        __sgl=""
        IFS= read -r __sgl < "$__sgf" 2>/dev/null || :
        if [ -n "$__sgl" ] && [ -e "$__sgl/${TASK_ENDED_MARK}" ] && [ "$__sgl/${TASK_ENDED_MARK}" -nt "$__sgf" ]; then continue; fi
        printf '%s ' "$__sgo"
      done) || :
      if [ -n "$__sg_users" ]; then
        {
          printf 'Stella refused "git %s ..." here: other tasks that are still running use this worktree (%s): %s\\n' "$__sg_sub" "$__stella_git_wt" "$__sg_users"
          printf 'It works on the whole tree, so it would also throw away their uncommitted and resolved changes.\\n'
          printf 'Do it safely: name only your own files (git checkout --ours -- path/a path/b, git restore -- path/a, git clean -f -- path/a), or do the work in a worktree of your own (git worktree add <dir> HEAD) and bring it back as a commit.\\n'
          printf 'If those tasks are done with this worktree or agree, run it again as: ${GIT_GUARD_OVERRIDE_ENV}=1 git %s ...\\n' "$__sg_sub"
        } >&2
        return 1
      fi
    fi
  fi
  command git "$@"
}
if [ -n "\${ZSH_VERSION:-}\${BASH_VERSION:-}" ]; then
  eval 'function git { __stella_git "$@"; }'
else
  eval 'git() { __stella_git "$@"; }'
fi
`;

let written: { dir: string; file: string } | undefined;

/** Writes the guard into Stella's data folder (once per change) and returns its path. */
export const ensureGitGuard = (stellaDataDir: string): string | undefined => {
  if (process.platform === "win32") return undefined;
  const dir = path.resolve(stellaDataDir);
  const file = path.join(dir, "task-processes", GUARD_FILE);
  if (written?.dir === dir) return written.file;
  const contents = gitGuardScript();
  try {
    let current: string | undefined;
    try {
      current = readFileSync(file, "utf8");
    } catch {
      current = undefined;
    }
    if (current !== contents) {
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, contents, { mode: 0o644 });
      renameSync(temp, file);
    }
    written = { dir, file };
    return file;
  } catch {
    return undefined;
  }
};

/** Sources the guard first in a POSIX shell's command, where the shell started for it has it. */
export const GIT_GUARD_SOURCE_PREFIX = `if [ -n "\${${GIT_GUARD_ENV}:-}" ] && [ -r "$${GIT_GUARD_ENV}" ]; then . "$${GIT_GUARD_ENV}"; fi; `;