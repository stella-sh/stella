// Isolation helpers shared by Stella's test-copy harness (session.ts) and the verify-stella skill's scripts
// (.agents/skills/verify-stella/cli/isolation.mjs re-exports these). Plain JS, so node-run scripts import it too;
// it ships with the app, so session.ts runs from an installed app's draft, which has no .agents/.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));

const swayCacheDir = () =>
  path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache"), "stella-verify", "sway");

/**
 * A sway for a hidden Rune run's private headless Wayland display (wlroots' headless backend,
 * software rendering): the system's, or one unpacked into the cache by fetch-sway.sh (beside this file).
 * `libDir` is set for the unpacked one, which runs with it on LD_LIBRARY_PATH; `grim` (with
 * `grimLibDir` likewise) takes shots of its screen.
 */
export const ensureSway = () => {
  const own = process.env.STELLA_VERIFY_SWAY?.trim();
  if (own && existsSync(own)) return { path: own, libDir: null };
  const cached = path.join(swayCacheDir(), "usr/bin/sway");
  const result = spawnSync(path.join(scriptsDir, "fetch-sway.sh"), [], { encoding: "utf8", env: { ...process.env, STELLA_VERIFY_SWAY_DIR: swayCacheDir() } });
  const found = result.status === 0 ? result.stdout.trim().split("\n").pop() : "";
  if (!found || !existsSync(found)) return { path: null, libDir: null, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().slice(-600) };
  // grim for shots of its screen: the system's, or the one fetch-sway.sh unpacked.
  const systemGrim = spawnSync("sh", ["-c", "command -v grim"], { encoding: "utf8" }).stdout?.trim();
  const cachedGrim = path.join(swayCacheDir(), "usr/bin/grim");
  const grim = systemGrim || (existsSync(cachedGrim) ? cachedGrim : null);
  return { path: found, libDir: found === cached ? path.join(swayCacheDir(), "usr/lib") : null, grim, grimLibDir: grim === cachedGrim ? path.join(swayCacheDir(), "usr/lib") : null };
};

const installedAppDirs = () =>
  [
    process.env.STELLA_APP_DIR,
    path.join(os.homedir(), ".local/share/stella/app"),
    path.join(os.homedir(), "Library/Application Support/Stella/app"),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Stella", "app") : null,
  ].filter((dir) => dir && existsSync(dir));

const gitCommonDir = (dir) => {
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8" });
  if (result.status !== 0) return null;
  try {
    return realpathSync(result.stdout.trim());
  } catch {
    return null;
  }
};

/**
 * The installed Stella whose git data `checkout` shares (it is that checkout or a worktree of it), or null.
 * A test copy there rewrites the installed app's update refs and breaks its Update.
 */
export const installedAppSharingGit = (checkout) => {
  const ours = gitCommonDir(checkout);
  if (!ours) return null;
  return installedAppDirs().find((dir) => gitCommonDir(dir) === ours) ?? null;
};

const claudeSourceDirs = () => [
  ...new Set([process.env.STELLA_VERIFY_CLAUDE_SOURCE_DIR?.trim(), process.env.CLAUDE_CONFIG_DIR?.trim(), path.join(os.homedir(), ".claude")].filter(Boolean)),
];

const claudeCredentialSources = () => claudeSourceDirs().map((dir) => path.join(dir, ".credentials.json"));

const claudeKeychainServices = () => [
  "Claude Code-credentials",
  ...claudeSourceDirs()
    .filter((dir) => dir !== path.join(os.homedir(), ".claude"))
    .map((dir) => `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`),
];

const readMacKeychainCredential = (service) => {
  if (process.platform !== "darwin") return null;
  try {
    const raw = execFileSync("security", ["find-generic-password", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const MIN_TOKEN_LIFETIME_MS = 30 * 60_000;

const claudeAccountIdentity = (source) => {
  const candidates = source.startsWith("macOS keychain")
    ? [path.join(os.homedir(), ".claude.json")]
    : [path.join(path.dirname(source), ".claude.json"), path.join(path.dirname(path.dirname(source)), ".claude.json")];
  for (const file of candidates) {
    try {
      const account = JSON.parse(readFileSync(file, "utf8"))?.oauthAccount;
      if (account && typeof account.emailAddress === "string") {
        const keep = ["accountUuid", "emailAddress", "organizationUuid", "organizationName", "organizationRole", "displayName", "seatTier"];
        return Object.fromEntries(keep.filter((key) => account[key] !== undefined).map((key) => [key, account[key]]));
      }
    } catch {}
  }
  return null;
};

/** `fixturePlan`: a synthetic login's plan and seat tier ("pro", "team:team_standard", "max"), as Claude Code records them. */
export const borrowClaudeLogin = ({ claudeConfigDir, oauthToken, fixturePlan = "" }) => {
  let oauth;
  let source;
  let fixtureAccount = null;
  if (oauthToken) {
    const [subscriptionType, seatTier] = fixturePlan.split(":");
    oauth = {
      accessToken: oauthToken,
      refreshToken: null,
      expiresAt: Date.now() + 365 * 24 * 3600_000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: subscriptionType || null,
    };
    if (fixturePlan) {
      fixtureAccount = {
        accountUuid: "00000000-0000-4000-8000-000000000001",
        emailAddress: `fixture-${subscriptionType}${seatTier ? `-${seatTier}` : ""}@stella.invalid`.replace(/_/g, "-"),
        organizationUuid: "00000000-0000-4000-8000-000000000002",
        ...(seatTier ? { seatTier } : {}),
      };
    }
    source = "STELLA_VERIFY_CLAUDE_OAUTH_TOKEN";
  } else {
    const candidates = [];
    for (const file of claudeCredentialSources()) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8"))?.claudeAiOauth;
        if (parsed?.accessToken) candidates.push({ oauth: parsed, source: file });
      } catch {}
    }
    for (const service of claudeKeychainServices()) {
      const keychain = readMacKeychainCredential(service)?.claudeAiOauth;
      if (keychain?.accessToken) candidates.push({ oauth: keychain, source: `macOS keychain: ${service}` });
    }
    candidates.sort((a, b) => (b.oauth.expiresAt ?? 0) - (a.oauth.expiresAt ?? 0));
    const best = candidates[0];
    if (!best) throw new Error("No Claude Code login on this computer to borrow (looked at $CLAUDE_CONFIG_DIR, ~/.claude and the macOS keychain).");
    if ((best.oauth.expiresAt ?? 0) - Date.now() < MIN_TOKEN_LIFETIME_MS) {
      throw new Error("The newest Claude access token here expires within 30 minutes. Run any `claude` command to refresh it, then launch again.");
    }
    oauth = {
      accessToken: best.oauth.accessToken,
      refreshToken: null,
      expiresAt: best.oauth.expiresAt,
      scopes: best.oauth.scopes,
      subscriptionType: best.oauth.subscriptionType ?? null,
      rateLimitTier: best.oauth.rateLimitTier ?? null,
    };
    source = best.source;
  }
  mkdirSync(claudeConfigDir, { recursive: true, mode: 0o700 });
  const file = path.join(claudeConfigDir, ".credentials.json");
  writeFileSync(file, `${JSON.stringify({ claudeAiOauth: oauth })}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  const account = oauthToken ? fixtureAccount : claudeAccountIdentity(source);
  if (account) {
    writeFileSync(
      path.join(claudeConfigDir, ".claude.json"),
      `${JSON.stringify({ oauthAccount: account })}\n`,
      { mode: 0o600 },
    );
  }
  let status = null;
  try {
    const claude = execFileSync(process.platform === "win32" ? "where" : "which", ["claude"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeConfigDir };
    delete env.ANTHROPIC_BASE_URL; // Check the isolated login locally, never on a shell-configured endpoint.
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[name];
    const out = execFileSync(claude, ["auth", "status", "--json"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    const parsed = JSON.parse(out);
    status = { loggedIn: Boolean(parsed.loggedIn ?? parsed.logged_in), subscriptionType: parsed.subscriptionType ?? null };
  } catch {
    status = { loggedIn: null };
  }
  return {
    source,
    refreshToken: "not copied",
    expiresAt: new Date(oauth.expiresAt).toISOString(),
    file,
    status,
  };
};

export const removeBorrowedClaudeLogin = (claudeConfigDir) => {
  if (!claudeConfigDir) return false;
  const file = path.join(claudeConfigDir, ".credentials.json");
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
};

/**
 * The real home of this OS user, from the password database rather than $HOME (which a test overrides).
 * A keyring daemon or any XDG writer whose folders resolve in here writes the user's real data.
 */
export const realUserHome = () => {
  try {
    return os.userInfo().homedir || os.homedir();
  } catch {
    return os.homedir();
  }
};

const resolveLoose = (p) => {
  // realpath of the deepest existing ancestor, so a folder not made yet still resolves through symlinks.
  let head = path.resolve(p);
  const tail = [];
  while (!existsSync(head) && path.dirname(head) !== head) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  try {
    head = realpathSync(head);
  } catch {}
  return path.join(head, ...tail);
};

const within = (child, parent) => {
  const rel = path.relative(resolveLoose(parent), resolveLoose(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Every per-user folder a desktop program writes to, all under `home`: HOME and the five XDG base
 * folders, plus XDG_RUNTIME_DIR when given (the session bus and daemons' sockets live there). Agent
 * shells on Linux export XDG_DATA_HOME, XDG_CONFIG_HOME and the rest pointing at the real home, so a
 * test that changes only HOME still writes there (a throwaway gnome-keyring once saved its "login"
 * keyring into the real ~/.local/share/keyrings this way). Set them all, or start from `env -i`.
 */
export const isolatedXdgEnv = (home, runtimeDir) => ({
  HOME: home,
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  ...(runtimeDir ? { XDG_RUNTIME_DIR: runtimeDir } : {}),
});

/**
 * Why a keyring daemon (gnome-keyring-daemon, kwalletd) started with `env` would reach the user's real
 * keyring, or null when it is isolated: its data folder (XDG_DATA_HOME, else HOME/.local/share) inside
 * the real home, or the real runtime folder (/run/user/<uid>, where the real daemon's control socket
 * and the real session bus are), or the real session bus. The same rule guards `gnome-keyring-daemon`
 * in Stella's agent shells (packages/runtime/kernel/tools/keyring-guard.ts).
 */
export const keyringDaemonRefusal = (env = process.env) => {
  if (process.platform !== "linux") return null;
  const real = realUserHome();
  const uid = process.getuid?.();
  const dataHome = env.XDG_DATA_HOME?.startsWith("/") ? env.XDG_DATA_HOME : path.join(env.HOME || real, ".local", "share");
  if (within(dataHome, real)) return `its data folder (${dataHome}) is inside the real home ${real}`;
  const realRuntime = uid === undefined ? null : `/run/user/${uid}`;
  if (realRuntime && env.XDG_RUNTIME_DIR && within(env.XDG_RUNTIME_DIR, realRuntime)) return `it would use the real runtime folder ${realRuntime}, where the user's keyring daemon listens`;
  if (realRuntime && (env.DBUS_SESSION_BUS_ADDRESS ?? "").includes(`${realRuntime}/`)) return "it would register on the user's real session bus";
  if (!env.DBUS_SESSION_BUS_ADDRESS) return "it has no private session bus (DBUS_SESSION_BUS_ADDRESS is unset)";
  return null;
};
