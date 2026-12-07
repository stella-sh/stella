import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * A login shell's starting state, captured once and replayed into a plain `bash -c`, so a `code` cell's
 * `sh` doesn't source the profile on every command. Only used when a replay was proven to start in the
 * same state as `bash -lc`: the same environment, functions, shell variables, options (other than
 * `login_shell` itself), umask, traps, aliases and directory, with nothing printed while the profile
 * ran. Anything else (other shells, profiles that print, arrays or options the replay can't recreate)
 * keeps the login shell. Snapshots are per exact base environment, shell and directory, expire after
 * SNAPSHOT_TTL_MS and whenever a startup file changes; a miss runs the login shell and probes in the
 * background, so no command runs twice or waits on a probe.
 */
export type LoginShellSnapshot = Readonly<{
  /** Environment entries to set over the base environment (exports, plus functions and unexported variables the prefix un-exports). */
  set: Readonly<Record<string, string>>;
  unset: readonly string[];
  /** One-line prefix (ending in "; ") that un-exports the variables and functions passed through the environment. */
  prefix: string;
}>;

const SNAPSHOT_TTL_MS = 2 * 60_000;
const MAX_SNAPSHOTS = 32;
const MAX_CONCURRENT_PROBES = 2;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BYTES = 4 * 1024 * 1024;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Entry = { fingerprint: string; at: number; snapshot: LoginShellSnapshot | null };
const snapshots = new Map<string, Entry>();
const probing = new Set<string>();

// Variables that differ between any two runs of the same shell, or by how it was started.
const VOLATILE_VARIABLES = [
  "BASHPID", "RANDOM", "SRANDOM", "SECONDS", "EPOCHREALTIME", "EPOCHSECONDS", "LINENO", "BASH_LINENO",
  "BASH_COMMAND", "BASH_EXECUTION_STRING", "BASHOPTS", "_", "PIPESTATUS", "BASH_ARGC", "BASH_ARGV",
  "BASH_ARGV0", "BASH_SOURCE", "FUNCNAME", "BASH_SUBSHELL", "HISTCMD", "COMP_WORDBREAKS", "BASH_REMATCH",
];

const envExecutable = (() => {
  let resolved: string | null | undefined;
  return (): string | null => {
    if (resolved !== undefined) return resolved;
    resolved = null;
    for (const candidate of ["/usr/bin/env", "/bin/env"]) {
      try {
        if (statSync(candidate).isFile()) {
          resolved = candidate;
          break;
        }
      } catch {}
    }
    return resolved;
  };
})();

// Writes the shell's state as NUL-separated frames, each ended by the nonce. Only builtins run, apart from
// env at its absolute path; nothing is passed as an argument, so $0 is what a real launch sees.
const dumpScript = (env: string, nonce: string): string =>
  [
    `__stella_probe_n=${nonce}`,
    `printf '%s\\0' "$__stella_probe_n"`,
    `${env} -0 || exit 97`,
    `printf '%s\\0' "$__stella_probe_n"`,
    `for __stella_probe_f in $(compgen -A function); do printf '%s\\0' "$__stella_probe_f"; declare -f "$__stella_probe_f"; printf '\\0'; done`,
    `printf '%s\\0' "$__stella_probe_n"`,
    `for __stella_probe_v in $(compgen -v); do case $__stella_probe_v in __stella_probe_*|${VOLATILE_VARIABLES.join("|")}) continue;; esac; printf '%s\\0' "$__stella_probe_v"; declare -p "$__stella_probe_v" 2>/dev/null; printf '\\0%s\\0' "\${!__stella_probe_v}"; done`,
    `printf '%s\\0' "$__stella_probe_n"`,
    `printf '%s\\n' "$$"; shopt -p; set +o; umask; trap -p; pwd -P; alias -p; printf '%s\\n' "$-"`,
    `printf '\\0%s\\0' "$__stella_probe_n"`,
  ].join("\n");

type ShellState = {
  env: Map<string, string>;
  functions: Map<string, string>;
  variables: Map<string, { declaration: string; value: string }>;
  misc: string;
};

// Two things a replay can't and needn't match: whether the shell calls itself a login shell, and its own
// PID inside a trap set at startup (Stella's task-process ledger writes `<pid>.end` on exit).
const normalizeMisc = (misc: string): string => {
  const [pid = "", ...lines] = misc.split("\n");
  return lines
    .filter((line) => line !== "shopt -s login_shell" && line !== "shopt -u login_shell")
    .map((line) => (pid && line.startsWith("trap -- ") ? line.split(pid).join("$$") : line))
    .join("\n");
};

const parseDump = (stdout: string, nonce: string): ShellState | null => {
  const tokens = stdout.split("\0");
  let index = 0;
  const next = () => (index < tokens.length ? tokens[index++]! : null);
  if (next() !== nonce) return null;
  const env = new Map<string, string>();
  for (let token = next(); token !== nonce; token = next()) {
    if (token === null) return null;
    const equals = token.indexOf("=");
    if (equals <= 0 || env.has(token.slice(0, equals))) return null;
    env.set(token.slice(0, equals), token.slice(equals + 1));
  }
  const functions = new Map<string, string>();
  for (let name = next(); name !== nonce; name = next()) {
    const body = next();
    if (name === null || body === null || functions.has(name)) return null;
    functions.set(name, body);
  }
  const variables = new Map<string, { declaration: string; value: string }>();
  for (let name = next(); name !== nonce; name = next()) {
    const declaration = next();
    const value = next();
    if (name === null || declaration === null || value === null || variables.has(name)) return null;
    variables.set(name, { declaration, value });
  }
  const misc = next();
  if (misc === null || next() !== nonce || next() !== "" || index !== tokens.length) return null;
  return {
    env,
    functions,
    variables,
    misc: normalizeMisc(misc),
  };
};

const runDump = (
  command: string,
  args: (nonce: string) => string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ShellState | null> =>
  new Promise((resolve) => {
    const nonce = randomBytes(16).toString("hex");
    let settled = false;
    const done = (state: ShellState | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(state);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args(nonce), {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      done(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      done(null);
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
    const stdout: Buffer[] = [];
    let bytes = 0;
    let stderr = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > PROBE_MAX_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {}
        done(null);
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on("data", () => {
      stderr = true;
    });
    child.on("error", () => done(null));
    child.on("close", (code) => {
      if (code !== 0 || stderr) {
        done(null);
        return;
      }
      done(parseDump(Buffer.concat(stdout).toString("utf8"), nonce));
    });
  });

const sameMap = <V>(left: Map<string, V>, right: Map<string, V>, equal: (a: V, b: V) => boolean) => {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (other === undefined || !equal(value, other)) return false;
  }
  return true;
};

const sameState = (left: ShellState, right: ShellState): boolean => {
  const withoutUnderscore = (env: Map<string, string>) => {
    const copy = new Map(env);
    copy.delete("_");
    return copy;
  };
  return (
    left.misc === right.misc &&
    sameMap(withoutUnderscore(left.env), withoutUnderscore(right.env), (a, b) => a === b) &&
    sameMap(left.functions, right.functions, (a, b) => a === b) &&
    sameMap(left.variables, right.variables, (a, b) => a.declaration === b.declaration && a.value === b.value)
  );
};

/** What a plain `bash -c` needs on top of the base environment to start where `bash -lc` does, or null. */
const replayOf = (login: ShellState, plain: ShellState): LoginShellSnapshot | null => {
  const set: Record<string, string> = {};
  const unset: string[] = [];
  for (const [key, value] of login.env) {
    if (key !== "_" && plain.env.get(key) !== value) set[key] = value;
  }
  for (const key of plain.env.keys()) {
    if (key !== "_" && !login.env.has(key)) unset.push(key);
  }
  const unexported: string[] = [];
  for (const [name, variable] of login.variables) {
    const before = plain.variables.get(name);
    if (before && before.declaration === variable.declaration && before.value === variable.value) continue;
    if (variable.declaration.startsWith("declare -x ")) continue;
    if (!variable.declaration.startsWith("declare -- ") || !NAME_RE.test(name) || name in set) return null;
    set[name] = variable.value;
    unexported.push(name);
  }
  const functions: string[] = [];
  for (const [name, body] of login.functions) {
    if (plain.functions.get(name) === body) continue;
    const header = `${name} () \n`;
    if (!NAME_RE.test(name) || !body.startsWith(header) || plain.functions.has(name)) return null;
    set[`BASH_FUNC_${name}%%`] = `() ${body.slice(header.length)}`;
    functions.push(name);
  }
  const prefix =
    (unexported.length > 0 ? `export -n ${unexported.join(" ")}; ` : "") +
    (functions.length > 0 ? `export -fn ${functions.join(" ")}; ` : "");
  return { set, unset, prefix };
};

export const applyLoginShellSnapshot = (
  env: NodeJS.ProcessEnv,
  snapshot: LoginShellSnapshot,
): NodeJS.ProcessEnv => {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of snapshot.unset) delete next[key];
  Object.assign(next, snapshot.set);
  return next;
};

const probe = async (
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<LoginShellSnapshot | null> => {
  const envPath = envExecutable();
  if (!envPath) return null;
  const [login, plain] = await Promise.all([
    runDump(shell, (nonce) => ["-lc", dumpScript(envPath, nonce)], cwd, env),
    runDump(shell, (nonce) => ["-c", dumpScript(envPath, nonce)], cwd, env),
  ]);
  if (!login || !plain) return null;
  const replay = replayOf(login, plain);
  if (!replay) return null;
  // The proof runs the replay the way a contained launch does, through /bin/sh's exec, so an environment
  // entry a wrapper would drop fails it here.
  const replayed = await runDump(
    "/bin/sh",
    (nonce) => ["-c", 'exec "$@"', "sh", shell, "-c", `${replay.prefix}${dumpScript(envPath, nonce)}`],
    cwd,
    applyLoginShellSnapshot(env, replay),
  );
  return replayed && sameState(login, replayed) ? replay : null;
};

const startupFiles = (home: string | undefined, bashEnv: string | undefined): string[] => [
  "/etc/profile",
  "/etc/bash.bashrc",
  "/etc/bashrc",
  ...(home
    ? [".bash_profile", ".bash_login", ".profile", ".bashrc"].map((name) => path.join(home, name))
    : []),
  ...(bashEnv ? [bashEnv] : []),
];

const statSignature = (file: string): string => {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : "-";
  } catch {
    return "?";
  }
};

const startupFingerprint = (env: NodeJS.ProcessEnv): string => {
  const parts = startupFiles(env.HOME, env.BASH_ENV).map(statSignature);
  parts.push(statSignature("/etc/profile.d"));
  try {
    for (const name of readdirSync("/etc/profile.d").sort()) {
      parts.push(statSignature(path.join("/etc/profile.d", name)));
    }
  } catch {}
  return parts.join("|");
};

const snapshotKey = (shell: string, cwd: string, env: NodeJS.ProcessEnv): string => {
  const hash = createHash("sha256");
  hash.update(shell).update("\0").update(cwd).update("\0");
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (typeof value === "string") hash.update(key).update("=").update(value).update("\0");
  }
  return hash.digest("hex");
};

/**
 * The proven login-shell replay for this exact launch, or undefined (run the login shell as before).
 * A miss starts one background probe for next time.
 */
export const lookupLoginShellSnapshot = (
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): LoginShellSnapshot | undefined => {
  if (process.platform === "win32" || path.posix.basename(shell) !== "bash" || !path.isAbsolute(shell)) {
    return undefined;
  }
  const key = snapshotKey(shell, cwd, env);
  const fingerprint = startupFingerprint(env);
  const entry = snapshots.get(key);
  const now = Date.now();
  if (entry && entry.fingerprint === fingerprint && now - entry.at < SNAPSHOT_TTL_MS) {
    snapshots.delete(key);
    snapshots.set(key, entry);
    return entry.snapshot ?? undefined;
  }
  if (!probing.has(key) && probing.size < MAX_CONCURRENT_PROBES) {
    probing.add(key);
    void probe(shell, cwd, env)
      .catch(() => null)
      .then((snapshot) => {
        probing.delete(key);
        // A startup file that changed while probing makes this result stale before it is stored.
        if (startupFingerprint(env) !== fingerprint) return;
        snapshots.delete(key);
        snapshots.set(key, { fingerprint, at: Date.now(), snapshot });
        while (snapshots.size > MAX_SNAPSHOTS) {
          const oldest = snapshots.keys().next().value;
          if (oldest === undefined) break;
          snapshots.delete(oldest);
        }
      });
  }
  return undefined;
};