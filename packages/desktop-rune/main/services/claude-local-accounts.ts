import { onServerClockMove, serverNow, steadyNow } from "@stella/contracts/server-clock";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import {
  CLAUDE_LOGIN_WARN_BEFORE_MS,
  type ClaudeLocalAccountsState,
  type ClaudeLocalConfig,
  type ClaudeLocalLoginStart,
  type ClaudeLoginAttention,
} from "@stella/contracts/claude-local-accounts";
import type { ClaudeLocalLogin, EngineConnection } from "@stella/contracts/backend/engines";
import { readStoredClaudeLogin, type StoredClaudeLogin } from "@stella/contracts/claude-login";
import { buildExternalCliChildEnv } from "@stella/node-shared/integrations/external-cli-resolution";
import { effectiveClaudeConfigDir, readClaudeLogin, readClaudeOAuthAccount as storedAccount } from "@stella/node-shared/integrations/claude-login-store";
import { isClaudeFolderSignedOut, markClaudeFolderSignedOut, signedOutClaudeFoldersBeside } from "@stella/node-shared/integrations/claude-signed-out-folders";
import { isStandInActive, parseStandInScript, STAND_IN_SCRIPT_ENV, STAND_IN_SCRIPT_PARTS } from "@stella/contracts/stand-in";
import type {
  ClaudeCliInstallProgress,
  ClaudeCliInstallResult,
} from "@stella/contracts/claude-local-accounts";
import { callRuntimeAppService, watchAppServiceProgress } from "./runtime-app-services.js";
import { claudeKeychainReach } from "./claude-keychain-reach.js";
import type { EngineAccountAccess } from "./engine-account-access.js";
import { t } from "./i18n-service.js";

const ACCOUNTS_DIR = "claude-accounts";
const DEFAULT_CONFIG_ID = "default";
const ACTIVE_FILE = "active.json";
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const LOGIN_URL_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 20_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const FOCUS_REFRESH_MIN_INTERVAL_MS = 30_000;
const REPORT_SETTLE_MS = 15_000;
const REPORT_RETRY_MIN_INTERVAL_MS = 60_000;
const FIRST_CHECK_DELAY_MS = 20_000;
const PERIODIC_CHECK_MS = 30 * 60_000;
const SIGNED_OUT_RECHECK_MS = 60_000;

const STRIPPED_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

const standIn = () => isStandInActive(process.env);
const STAND_IN_EMAIL = "stand-in@stella.invalid";

const standInPlan = (): { plan: string; seatTier?: string } => {
  const file =
    process.env[STAND_IN_SCRIPT_ENV]?.trim() ||
    path.join(process.env.STELLA_DATA_DIR?.trim() || path.join(homedir(), ".stella"), ...STAND_IN_SCRIPT_PARTS);
  let claude: { plan?: string; seatTier?: string } | undefined;
  try {
    claude = parseStandInScript(fs.readFileSync(file, "utf8"))?.claude;
  } catch {
    claude = undefined;
  }
  return { plan: claude?.plan ?? "max", ...(claude?.seatTier ? { seatTier: claude.seatTier } : {}) };
};

type ConfigStatus = ClaudeLocalConfig & {
  dir: string | null;
  known: boolean;
  createdAt: number;
};

/** Claude Code's own default: `CLAUDE_CONFIG_DIR` when set, else ~/.claude. */
const defaultConfigDir = (): string | null => process.env.CLAUDE_CONFIG_DIR?.trim() || null;

/**
 * The login stored for a config directory, read where Claude Code keeps it
 * (on macOS the login keychain by path, not through the Keychain search list)
 * without any secret leaving this function. Used when `claude auth status`
 * reports a different credential (a token in Claude Code's settings), or none
 * because its own Keychain lookup came back empty: the stored login is what
 * Stella's turns run on (the runtime hands it to Claude Code).
 */
const readStoredLogin = async (dir: string | null): Promise<StoredClaudeLogin & { plan?: string }> => {
  const stored = await readClaudeLogin(effectiveClaudeConfigDir(dir)).catch(() => null);
  if (!stored) return { present: false, alive: false };
  const plan = text(stored.oauth.subscriptionType);
  return { ...readStoredClaudeLogin(JSON.stringify(stored.document), serverNow()), ...(plan ? { plan } : {}) };
};

const storedEmail = (dir: string | null): string | undefined => storedAccount(dir).email;

const epochMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

type PendingLogin = {
  loginId: string;
  configId: string;
  dir: string | null;
  isNew: boolean;
  child: ChildProcess;
  output: string;
  exited: Promise<number | null>;
  exitCode: number | null | undefined;
  timer: ReturnType<typeof setTimeout>;
  outcome: Promise<ClaudeLocalConfig>;
  finishing: boolean;
  canceled: boolean;
};

export type ClaudeCodeConfigForTurn = {
  configDir: string | null;
  email?: string;
  signedIn: boolean;
  unreachable?: "keychain";
  plan?: string;
  seatTier?: string;
};

export type ClaudeLocalAccountsOptions = {
  stellaDataDir: string;
  engineAccounts: EngineAccountAccess;
  loadDeviceId: () => Promise<string | null>;
  onChanged: () => void;
  onCliFound?: () => void;
  backgroundChecks?: () => boolean;
  /** Moves the sessions of the account's signed-out folders into this one (claude-signed-out-sessions.ts). */
  takeOverSessions?: (login: { configDir: string; email: string }) => Promise<void>;
};

const ANSI_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[A-Za-z]/g;
const stripAnsi = (text: string) => text.replace(ANSI_PATTERN, "");

export const parseClaudeLoginUrl = (output: string): string | null => {
  const osc = /\u001b\]8;[^;]*;(https:\/\/[^\u0007\u001b\s]+)(?:\u0007|\u001b\\)/.exec(output);
  if (osc?.[1]) return osc[1];
  const plain = /https:\/\/\S+/.exec(stripAnsi(output));
  return plain ? plain[0] : null;
};

const lastErrorLine = (output: string): string | null => {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.replace(/^.*Paste code here if prompted >\s*/, "").trim())
    .filter((line) => line && !/^Opening browser|^If the browser didn't open/i.test(line));
  return lines.at(-1) ?? null;
};

const lower = (value: string | undefined) => value?.trim().toLowerCase() || undefined;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export class ClaudeLocalAccounts {
  private configs: ConfigStatus[] | null = null;
  private cliInstalled = false;
  private cliProblem: string | null = null;
  private refreshing: Promise<void> | null = null;
  private lastRefreshAt = 0;
  private readonly logins = new Map<string, PendingLogin>();
  private lastBroadcast = "";
  private reporting = false;
  private reportAgain = false;
  private lastSent: { key: string; at: number } | null = null;
  private lastFailed: { key: string; at: number } | null = null;
  private deviceId: string | null = null;
  private readonly unsubscribeClock: () => void;
  private readonly unsubscribe: () => void;
  private installing: Promise<ClaudeCliInstallResult> | null = null;
  private readonly installListeners = new Set<(progress: ClaudeCliInstallProgress) => void>();
  private readonly installAbort = new AbortController();
  private readonly rejected = new Map<string, number | null>();
  private pickedHere: string | null | undefined;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  private configsFull = false;
  private refreshingFull = false;

  constructor(private readonly options: ClaudeLocalAccountsOptions) {
    this.unsubscribeClock = onServerClockMove(() => {
      this.lastRefreshAt = 0;
      this.configsFull = false;
      // A CLI check already in flight may have judged some folders before the correction.
      void Promise.resolve(this.refreshing).finally(() => {
        if (!this.installAbort.signal.aborted) return this.refresh({ localOnly: !this.backgroundChecksAllowed() });
      }).catch(() => undefined);
    });
    this.unsubscribe = options.engineAccounts.onSettingsChanged(() => {
      this.broadcastIfChanged();
      void this.reportIfChanged();
    });
    void this.loadDeviceId().then(() => this.broadcastIfChanged());
    const check = () => {
      if (this.backgroundChecksAllowed()) void this.refresh().catch(() => undefined);
    };
    const first = setTimeout(check, FIRST_CHECK_DELAY_MS);
    const periodic = setInterval(check, PERIODIC_CHECK_MS);
    first.unref?.();
    periodic.unref?.();
    this.timers.push(first, periodic);
  }

  private get accountsDir(): string {
    return path.join(this.options.stellaDataDir, ACCOUNTS_DIR);
  }

  async list(): Promise<ClaudeLocalAccountsState> {
    if (!this.configs || steadyNow() - this.lastRefreshAt >= FOCUS_REFRESH_MIN_INTERVAL_MS) {
      await this.refresh({ localOnly: !this.backgroundChecksAllowed() });
    }
    return this.state();
  }

  private backgroundChecksAllowed(): boolean {
    try {
      return this.options.backgroundChecks?.() ?? true;
    } catch {
      return true;
    }
  }

  noteWindowFocus(): void {
    if (!this.backgroundChecksAllowed()) return;
    if (steadyNow() - this.lastRefreshAt < FOCUS_REFRESH_MIN_INTERVAL_MS) return;
    void this.refresh().catch(() => undefined);
  }

  async configForTurn(
    options: { recheck?: boolean; cached?: boolean } = {},
  ): Promise<ClaudeCodeConfigForTurn> {
    const passiveLocal = options.cached === true && !options.recheck && !this.backgroundChecksAllowed();
    if (!this.configs || options.recheck || (!options.cached && !this.configsFull)) {
      await this.refresh({ localOnly: passiveLocal }).catch(() => undefined);
    }
    let resolved = this.resolveForTurn();
    if (!resolved.signedIn) {
      if (options.cached) {
        if (steadyNow() - this.lastRefreshAt >= SIGNED_OUT_RECHECK_MS) {
          void this.refresh({ localOnly: passiveLocal }).catch(() => undefined);
        }
        return resolved;
      }
      if (!options.recheck) {
        await this.refresh().catch(() => undefined);
        resolved = this.resolveForTurn();
      }
    }
    return resolved;
  }

  async noteRejected(configDir: string | null): Promise<void> {
    if (standIn()) return;
    const found = (this.configs ?? []).find((entry) => entry.dir === configDir);
    if (!found) return;
    const unreachable =
      !(await readStoredLogin(configDir)).present &&
      (await claudeKeychainReach(configDir ?? defaultConfigDir())) === "unreachable";
    const config = (this.configs ?? []).find((entry) => entry.configId === found.configId);
    if (!config) return;
    if (unreachable) {
      console.warn("[claude-accounts] a Claude login is in the login keychain but Keychain lookups don't find it", {
        configId: config.configId,
      });
    } else {
      this.rejected.set(config.configId, config.loginExpiresAt ?? null);
    }
    this.configs = (this.configs ?? []).map((entry) => {
      if (entry !== config) return entry;
      const { ended: _ended, unreachable: _unreachable, ...rest } = entry;
      return unreachable
        ? { ...rest, loggedIn: false, unreachable: "keychain" as const }
        : { ...rest, loggedIn: false, ended: true };
    });
    this.broadcastIfChanged();
    void this.reportIfChanged();
  }

  retryRefused(): boolean {
    if (this.rejected.size === 0) return false;
    this.rejected.clear();
    return true;
  }

  state(): ClaudeLocalAccountsState {
    const active = this.activeConfig();
    const chosenEmail = this.chosenAccount()?.email;
    const attention = this.attention(active);
    return {
      cliInstalled: this.cliInstalled,
      configs: (this.configs ?? []).map(
        ({ configId, isDefault, loggedIn, email, plan, seatTier, loginExpiresAt, ended, unreachable }) => ({
          configId,
          isDefault,
          loggedIn,
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          ...(seatTier ? { seatTier } : {}),
          ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}),
          ...(ended ? { ended: true } : {}),
          ...(unreachable ? { unreachable } : {}),
        }),
      ),
      activeConfigId: active?.configId ?? null,
      ...(active ? { activeReason: this.reasonFor(active) } : {}),
      ...(chosenEmail ? { chosenEmail } : {}),
      ...(attention ? { attention } : {}),
    };
  }

  private attention(active: ConfigStatus | null): ClaudeLoginAttention | undefined {
    if (!this.cliInstalled) return undefined;
    if (active) {
      const expiresAt = active.loginExpiresAt;
      if (expiresAt === undefined || expiresAt - serverNow() > CLAUDE_LOGIN_WARN_BEFORE_MS) return undefined;
      return {
        state: "ending",
        configId: active.configId,
        ...(active.email ? { email: active.email } : {}),
        expiresAt,
      };
    }
    const wanted = lower(this.chosenAccount()?.email);
    const unreachable = (this.configs ?? []).filter((config) => config.unreachable);
    if (unreachable.length > 0) {
      const config =
        (wanted ? unreachable.find((entry) => lower(entry.email) === wanted) : undefined) ??
        unreachable.find((entry) => entry.isDefault) ??
        unreachable[0]!;
      return {
        state: "unreachable",
        configId: config.configId,
        ...(config.email ? { email: config.email } : {}),
      };
    }
    const ended = (this.configs ?? []).filter((config) => config.ended);
    if (ended.length === 0) return undefined;
    const config =
      (wanted ? ended.find((entry) => lower(entry.email) === wanted) : undefined) ??
      ended.find((entry) => entry.isDefault) ??
      ended[0]!;
    return {
      state: "ended",
      configId: config.configId,
      ...(config.email ? { email: config.email } : {}),
    };
  }

  async startRemoteLogin(params: Record<string, unknown>): Promise<ClaudeLocalLoginStart> {
    const email = text(params.email);
    return await this.startLogin({ ...(email ? { email } : {}), remote: true });
  }

  async finishRemoteLogin(params: Record<string, unknown>): Promise<{ email?: string }> {
    const loginId = text(params.loginId) ?? "";
    const code = typeof params.code === "string" ? params.code : "";
    const config = await this.finishLogin(loginId, code);
    return config.email ? { email: config.email } : {};
  }

  cancelRemoteLogin(params: Record<string, unknown>): null {
    this.cancelLogin(text(params.loginId) ?? "");
    return null;
  }

  async startLogin(
    options: { configId?: string; email?: string; remote?: boolean } = {},
  ): Promise<ClaudeLocalLoginStart> {
    if (standIn()) throw new Error(t("claudeLogin.errors.standIn"));
    const executable = await this.resolveCli();
    if (!executable) throw new Error(this.cliProblem ?? t("claudeLogin.errors.notInstalled"));
    if (!this.configs) await this.refresh();
    let configId: string;
    let dir: string | null;
    let isNew = false;
    if (options.configId === DEFAULT_CONFIG_ID) {
      const current = this.configs?.find((config) => config.isDefault);
      if (current?.loggedIn) {
        throw new Error(t("claudeLogin.errors.ownLoginSignedIn"));
      }
      configId = DEFAULT_CONFIG_ID;
      dir = null;
    } else if (options.configId) {
      const existing = this.configs?.find((config) => config.configId === options.configId);
      if (!existing || !existing.dir) throw new Error(t("claudeLogin.errors.loginGone"));
      configId = existing.configId;
      dir = existing.dir;
    } else {
      configId = randomBytes(6).toString("hex");
      dir = path.join(this.accountsDir, configId);
      fs.mkdirSync(this.accountsDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.accountsDir, 0o700);
      fs.mkdirSync(dir, { mode: 0o700 });
      isNew = true;
    }
    for (const pending of this.logins.values()) {
      if (pending.configId === configId) this.endLogin(pending, { kill: true });
    }

    const email = text(options.email);
    const child = spawn(
      executable,
      ["auth", "login", "--claudeai", ...(email ? ["--email", email] : [])],
      {
        env: {
          ...this.childEnv(executable, dir),
          ...(options.remote && process.platform !== "win32" ? { BROWSER: "true" } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const loginId = randomBytes(12).toString("hex");
    let resolveExit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => (resolveExit = resolve));
    const pending: PendingLogin = {
      loginId,
      configId,
      dir,
      isNew,
      child,
      output: "",
      exited,
      exitCode: undefined,
      timer: setTimeout(() => this.endLogin(pending, { kill: true }), LOGIN_TIMEOUT_MS),
      outcome: exited.then((code) => this.settleLogin(pending, code)),
      finishing: false,
      canceled: false,
    };
    void pending.outcome.catch(() => undefined);
    this.logins.set(loginId, pending);
    const append = (chunk: Buffer) => {
      pending.output += chunk.toString("utf8");
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.stdin?.on("error", () => undefined);
    child.once("error", (error) => {
      pending.output += `\n${error.message}\n`;
      pending.exitCode = pending.exitCode ?? -1;
      resolveExit(-1);
    });
    child.once("exit", (code) => {
      pending.exitCode = code;
      resolveExit(code);
    });

    try {
      const authorizeUrl = await new Promise<string>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error(t("claudeLogin.errors.didNotStart"))),
          LOGIN_URL_TIMEOUT_MS,
        );
        const check = () => {
          const url = parseClaudeLoginUrl(pending.output);
          if (url) {
            clearTimeout(deadline);
            resolve(url);
          }
        };
        child.stdout?.on("data", check);
        child.stderr?.on("data", check);
        void pending.exited.then(() => {
          clearTimeout(deadline);
          reject(new Error(lastErrorLine(pending.output) ?? t("claudeLogin.errors.ended")));
        });
      });
      return { loginId, authorizeUrl };
    } catch (error) {
      this.endLogin(pending, { kill: true });
      throw error;
    }
  }

  async waitLogin(loginId: string): Promise<ClaudeLocalConfig> {
    const pending = this.logins.get(loginId);
    if (!pending) throw new Error(t("claudeLogin.errors.endedStartAgain"));
    return await pending.outcome;
  }

  async finishLogin(loginId: string, code: string): Promise<ClaudeLocalConfig> {
    const pending = this.logins.get(loginId);
    if (!pending || pending.exitCode !== undefined) {
      throw new Error(t("claudeLogin.errors.endedStartAgain"));
    }
    const pasted = code.trim();
    if (!pasted) throw new Error(t("claudeLogin.errors.pasteCode"));
    if (pending.finishing) throw new Error(t("claudeLogin.errors.codeChecking"));
    pending.finishing = true;
    const before = pending.output.length;
    try {
      const outcome = await new Promise<"exited" | "reprompt">((resolve) => {
        const onData = () => {
          const added = stripAnsi(pending.output.slice(before));
          if (/invalid code|paste code here/i.test(added) && pending.exitCode === undefined) {
            resolve("reprompt");
          }
        };
        pending.child.stdout?.on("data", onData);
        pending.child.stderr?.on("data", onData);
        void pending.exited.then(() => resolve("exited"));
        pending.child.stdin?.write(`${pasted}\n`);
      });
      if (outcome === "reprompt") {
        throw new Error(
          lastErrorLine(pending.output.slice(before)) ?? t("claudeLogin.errors.codeRejected"),
        );
      }
      return await pending.outcome;
    } finally {
      pending.finishing = false;
    }
  }

  cancelLogin(loginId: string): { canceled: boolean } {
    const pending = this.logins.get(loginId);
    if (!pending) return { canceled: false };
    pending.canceled = true;
    this.endLogin(pending, { kill: true });
    return { canceled: true };
  }

  async signOut(configId: string): Promise<{ ok: true }> {
    if (!configId || configId === DEFAULT_CONFIG_ID) {
      throw new Error(t("claudeLogin.errors.ownLoginSignOut"));
    }
    if (!this.configs) await this.refresh();
    const config = this.configs?.find((entry) => entry.configId === configId);
    if (!config?.dir) return { ok: true };
    for (const pending of this.logins.values()) {
      if (pending.configId === configId) this.endLogin(pending, { kill: true });
    }
    await this.signOutOfFolder(config.dir, config.email);
    await this.refresh();
    return { ok: true };
  }

  async installCli(
    onProgress: (progress: ClaudeCliInstallProgress) => void,
  ): Promise<ClaudeCliInstallResult> {
    const existing = await this.resolveCli();
    if (existing) {
      this.broadcastIfChanged();
      return { status: "installed", version: null, executable: existing };
    }
    this.installListeners.add(onProgress);
    try {
      if (!this.installing) {
        const installId = randomBytes(12).toString("hex");
        const stopWatching = watchAppServiceProgress(installId, (notice) => {
          if (notice.type !== "install_progress") return;
          const progress = notice.progress as ClaudeCliInstallProgress;
          for (const listener of this.installListeners) listener(progress);
        });
        const cancel = () =>
          void callRuntimeAppService("cancelClaudeCliInstall", { installId }).catch(
            () => undefined,
          );
        this.installAbort.signal.addEventListener("abort", cancel, { once: true });
        this.installing = callRuntimeAppService<ClaudeCliInstallResult>("installClaudeCli", {
          installId,
        }).finally(() => {
          this.installAbort.signal.removeEventListener("abort", cancel);
          stopWatching();
          this.installing = null;
        });
      }
      const result = await this.installing;
      if (result.status === "installed") {
        await this.resolveCli();
        await this.refresh().catch(() => undefined);
        this.broadcastIfChanged();
      }
      return result;
    } finally {
      this.installListeners.delete(onProgress);
    }
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.unsubscribeClock();
    this.unsubscribe();
    this.installAbort.abort();
    for (const pending of [...this.logins.values()]) this.endLogin(pending, { kill: true });
  }

  private async resolveCli(): Promise<string | null> {
    let executable: string | null = null;
    let installed = false;
    const selected = await callRuntimeAppService<
      | { ok: true; executable: string }
      | { ok: false; unusable: boolean; message: string }
    >("selectClaudeCli", { repair: "background" }).catch(
      (error: unknown) =>
        ({
          ok: false,
          unusable: false,
          message: error instanceof Error ? error.message : String(error),
        }) as const,
    );
    if (selected.ok) {
      executable = selected.executable;
      installed = true;
      this.cliProblem = null;
    } else {
      installed = selected.unusable;
      this.cliProblem = installed ? selected.message : null;
    }
    const wasInstalled = this.cliInstalled;
    this.cliInstalled = installed;
    if (installed && !wasInstalled) this.options.onCliFound?.();
    return executable;
  }

  private childEnv(executable: string, dir: string | null): NodeJS.ProcessEnv {
    const env = buildExternalCliChildEnv(executable, process.env);
    for (const name of STRIPPED_ENV) delete env[name];
    if (dir) env.CLAUDE_CONFIG_DIR = dir;
    return env;
  }

  private runCli(
    executable: string,
    dir: string | null,
    args: string[],
    timeoutMs: number,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(executable, args, {
        env: this.childEnv(executable, dir),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.once("error", (error) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  private async readStatus(
    executable: string,
    configId: string,
    dir: string | null,
    createdAt: number,
    localOnly = false,
  ): Promise<ConfigStatus> {
    const base = { configId, isDefault: dir === null, dir, createdAt };
    if (standIn()) return { ...base, loggedIn: true, known: true, email: STAND_IN_EMAIL, ...standInPlan() };
    if (localOnly) {
      const stored = await readStoredLogin(dir);
      if (!stored.alive || (this.rejected.has(configId) && this.rejected.get(configId) === (stored.expiresAt ?? null))) {
        return { ...base, loggedIn: false, known: stored.present, ...(stored.present ? { ended: true } : {}) };
      }
      const { email, seatTier } = storedAccount(dir);
      return {
        ...base,
        loggedIn: true,
        known: true,
        ...(email ? { email } : {}),
        ...(stored.plan ? { plan: stored.plan } : {}),
        ...(seatTier ? { seatTier } : {}),
        ...(stored.expiresAt !== undefined ? { loginExpiresAt: stored.expiresAt } : {}),
      };
    }
    // `claude auth status` exits 1 while signed out; its JSON is still printed.
    const { stdout } = await this.runCli(executable, dir, ["auth", "status", "--json"], STATUS_TIMEOUT_MS);
    let status: Record<string, unknown>;
    try {
      status = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      return { ...base, loggedIn: false, known: false };
    }
    // Stella's turns run on the claude.ai login stored here. The status
    // describes a different credential when Claude Code's settings carry a
    // token (it then reports "oauth_token" with no account), and it keeps
    // saying signed in after the login's time limit until a request fails;
    // the stored login and its expiry are what count.
    let loggedIn: boolean;
    let email: string | undefined;
    let plan: string | undefined;
    let loginExpiresAt: number | undefined;
    let present: boolean;
    if (status.authMethod === "claude.ai") {
      loggedIn = status.loggedIn === true;
      present = true;
      email = text(status.email);
      plan = text(status.subscriptionType);
      loginExpiresAt = epochMs(status.loginExpiresAt);
    } else {
      const stored = await readStoredLogin(dir);
      loggedIn = stored.alive;
      present = stored.present;
      email = storedEmail(dir);
      plan = stored.plan;
      loginExpiresAt = stored.expiresAt;
    }
    if (loggedIn && loginExpiresAt !== undefined && loginExpiresAt <= serverNow()) loggedIn = false;
    if (!loggedIn && !present && (await claudeKeychainReach(dir ?? defaultConfigDir())) === "unreachable") {
      this.rejected.delete(configId);
      return {
        ...base,
        loggedIn: false,
        known: true,
        unreachable: "keychain",
        ...(email ? { email } : {}),
      };
    }
    if (this.rejected.has(configId)) {
      if (loggedIn && this.rejected.get(configId) === (loginExpiresAt ?? null)) loggedIn = false;
      else if (loggedIn) this.rejected.delete(configId);
    }
    const account = storedAccount(dir);
    const ended = !loggedIn && (present || Boolean(account.email) || this.rejected.has(configId));
    // `claude auth status` doesn't say the seat; Claude Code keeps it beside the email.
    const seatTier = loggedIn && (!email || !account.email || lower(account.email) === lower(email)) ? account.seatTier : undefined;
    return {
      ...base,
      loggedIn,
      known: true,
      ...(email ? { email } : {}),
      ...(plan && loggedIn ? { plan } : {}),
      ...(seatTier ? { seatTier } : {}),
      ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}),
      ...(ended ? { ended: true } : {}),
    };
  }

  private extraConfigDirs(): Array<{ configId: string; dir: string; createdAt: number }> {
    const pendingNew = new Set(
      [...this.logins.values()].filter((login) => login.isNew).map((login) => login.configId),
    );
    let names: string[];
    try {
      names = fs.readdirSync(this.accountsDir);
    } catch {
      return [];
    }
    return names
      .filter((name) => /^[a-f0-9]{6,64}$/.test(name) && !pendingNew.has(name))
      .flatMap((configId) => {
        const dir = path.join(this.accountsDir, configId);
        if (isClaudeFolderSignedOut(dir)) return [];
        try {
          const stat = fs.statSync(dir);
          if (!stat.isDirectory()) return [];
          return [{ configId, dir, createdAt: stat.birthtimeMs || stat.ctimeMs }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  private async loadDeviceId(): Promise<string | null> {
    const deviceId = await this.options.loadDeviceId().catch(() => null);
    if (deviceId) this.deviceId = deviceId;
    return this.deviceId;
  }

  private refresh(options: { localOnly?: boolean } = {}): Promise<void> {
    const full = options.localOnly !== true;
    if (this.refreshing) {
      if (full && !this.refreshingFull) return this.refreshing.then(() => this.refresh(options));
      return this.refreshing;
    }
    this.refreshingFull = full;
    const run = (async () => {
      if (!this.deviceId) await this.loadDeviceId();
      const executable = await this.resolveCli();
      if (!executable) {
        this.configs = this.cliInstalled ? (this.configs ?? []) : [];
      } else {
        const entries = [
          { configId: DEFAULT_CONFIG_ID, dir: null as string | null, createdAt: 0 },
          ...this.extraConfigDirs(),
        ];
        const previous = new Map((this.configs ?? []).map((config) => [config.configId, config]));
        const statuses = await Promise.all(
          entries.map((entry) =>
            this.readStatus(executable, entry.configId, entry.dir, entry.createdAt, options.localOnly === true),
          ),
        );
        this.configs = statuses
          .filter((status) => !status.dir || !isClaudeFolderSignedOut(status.dir))
          .map((status) => {
            const last = previous.get(status.configId);
            return status.known || !last?.known ? status : last;
          });
      }
      this.lastRefreshAt = steadyNow();
      this.configsFull = full;
      this.broadcastIfChanged();
      void this.reportIfChanged();
      if (full) this.takeOverSessions();
    })().finally(() => {
      if (this.refreshing === run) this.refreshing = null;
    });
    this.refreshing = run;
    return run;
  }

  private chosenAccount(): EngineConnection | null {
    const settings = this.options.engineAccounts.settings();
    if (settings?.claude) {
      const chosen = settings.claude.chosenAccountId;
      return chosen
        ? (settings.connections.find(
            (connection) => connection.provider === "anthropic" && connection.accountId === chosen,
          ) ?? null)
        : null;
    }
    const deviceId = this.deviceId;
    if (!deviceId) return null;
    return (
      this.options.engineAccounts
        .settings()
        ?.connections.find(
          (connection) =>
            connection.provider === "anthropic" &&
            (connection.places ?? []).some(
              (place) =>
                place.kind === "device" &&
                place.deviceId === deviceId &&
                (place.active ?? connection.active),
            ),
        ) ?? null
    );
  }

  private activeConfig(): ConfigStatus | null {
    const signedIn = (this.configs ?? []).filter((config) => config.loggedIn);
    const wanted = lower(this.chosenAccount()?.email ?? this.localChoice());
    return (
      (wanted ? signedIn.find((config) => lower(config.email) === wanted) : undefined) ??
      signedIn.find((config) => config.isDefault) ??
      signedIn[0] ??
      null
    );
  }

  /** A pick made without a Stella account, which is where a pick for every computer is kept. */
  private localChoice(): string | undefined {
    if (this.options.engineAccounts.settings()) return undefined;
    if (this.pickedHere === undefined) {
      let saved: { pickedHere?: unknown } = {};
      try {
        saved = JSON.parse(fs.readFileSync(path.join(this.accountsDir, ACTIVE_FILE), "utf8")) as { pickedHere?: unknown };
      } catch {}
      this.pickedHere = text(saved.pickedHere) ?? null;
    }
    return this.pickedHere ?? undefined;
  }

  async choose(configId: string): Promise<{ ok: true }> {
    if (!this.configs) await this.refresh();
    const config = this.configs?.find((entry) => entry.configId === configId);
    if (!config?.email) throw new Error(t("claudeLogin.errors.noLogin"));
    this.pickedHere = config.email;
    this.broadcastIfChanged();
    return { ok: true };
  }

  private reasonFor(config: ConfigStatus): "selected" | "own_login" | "other_login" {
    const wanted = lower(this.chosenAccount()?.email ?? this.localChoice());
    if (wanted && lower(config.email) === wanted) return "selected";
    return config.isDefault ? "own_login" : "other_login";
  }

  private resolveForTurn(): ClaudeCodeConfigForTurn {
    const configs = this.configs ?? [];
    if (!this.cliInstalled || !configs.some((config) => config.known)) {
      return { configDir: null, signedIn: true };
    }
    const config = this.activeConfig();
    if (!config) {
      return {
        configDir: null,
        signedIn: false,
        ...(configs.some((entry) => entry.unreachable) ? { unreachable: "keychain" as const } : {}),
      };
    }
    return {
      configDir: config.dir,
      ...(config.email ? { email: config.email } : {}),
      signedIn: true,
      ...(config.plan ? { plan: config.plan } : {}),
      ...(config.seatTier ? { seatTier: config.seatTier } : {}),
    };
  }

  /** A folder still in use keeps its sessions; the next check or the account's next turn tries again. */
  private takeOverSessions(): void {
    for (const { dir, email, loggedIn } of this.configs ?? []) {
      if (!dir || !email || !loggedIn) continue;
      if (!signedOutClaudeFoldersBeside(dir, email).some((folder) => fs.existsSync(path.join(folder, "projects")))) continue;
      void this.options.takeOverSessions?.({ configDir: dir, email }).catch(() => undefined);
    }
  }

  private signOutOfOlderDuplicates(fresh: ConfigStatus): void {
    const email = lower(fresh.email);
    if (!email) return;
    const older = (this.configs ?? []).filter(
      (config) =>
        !config.isDefault &&
        config.configId !== fresh.configId &&
        config.dir &&
        lower(config.email) === email,
    );
    if (older.length === 0) return;
    void Promise.all(older.map((config) => this.signOutOfFolder(config.dir!, config.email)))
      .then(() => this.refresh())
      .catch(() => undefined);
  }

  /** Only the sign-in goes. The folder never does: it can hold sessions that aren't anywhere else. */
  private async signOutOfFolder(dir: string, email: string | undefined): Promise<void> {
    if (path.dirname(dir) !== this.accountsDir) return;
    try {
      markClaudeFolderSignedOut(dir, email);
    } catch (error) {
      console.warn("[claude-accounts] couldn't note that an account folder is signed out", { code: (error as NodeJS.ErrnoException).code });
    }
    this.configs = (this.configs ?? []).filter((config) => config.dir !== dir);
    const executable = standIn() ? null : await this.resolveCli();
    if (executable) {
      await this.runCli(executable, dir, ["auth", "logout"], LOGOUT_TIMEOUT_MS);
    }
    fs.rmSync(path.join(dir, ".credentials.json"), { force: true });
  }

  private async settleLogin(pending: PendingLogin, code: number | null): Promise<ClaudeLocalConfig> {
    if (code !== 0 || pending.canceled) {
      this.endLogin(pending, { kill: false });
      throw new Error(
        pending.canceled
          ? t("claudeLogin.errors.canceled")
          : (lastErrorLine(pending.output) ?? t("claudeLogin.errors.failed")),
      );
    }
    this.endLogin(pending, { kill: false, succeeded: true });
    this.rejected.delete(pending.configId);
    // A check already running began before this sign-in and doesn't know it.
    await this.refreshing?.catch(() => undefined);
    await this.refresh();
    const signedIn = this.configs?.find((config) => config.configId === pending.configId);
    if (!signedIn?.loggedIn) {
      throw new Error(t("claudeLogin.errors.noLogin"));
    }
    if (pending.isNew) this.signOutOfOlderDuplicates(signedIn);
    return {
      configId: signedIn.configId,
      isDefault: signedIn.isDefault,
      loggedIn: true,
      ...(signedIn.email ? { email: signedIn.email } : {}),
      ...(signedIn.plan ? { plan: signedIn.plan } : {}),
    };
  }

  private endLogin(
    pending: PendingLogin,
    options: { kill: boolean; succeeded?: boolean },
  ): void {
    if (this.logins.get(pending.loginId) !== pending) return;
    this.logins.delete(pending.loginId);
    clearTimeout(pending.timer);
    if (options.kill && pending.exitCode === undefined) {
      pending.child.kill();
    }
    if (pending.isNew && !options.succeeded && pending.dir) {
      const dir = pending.dir;
      const remove = () => {
        if (fs.existsSync(path.join(dir, "projects"))) return;
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      };
      if (pending.exitCode === undefined) void pending.exited.then(remove);
      else remove();
    }
  }

  private broadcastIfChanged(): void {
    const state = this.state();
    const key = JSON.stringify(state);
    if (key === this.lastBroadcast) return;
    this.lastBroadcast = key;
    this.rememberActive(state);
    this.options.onChanged();
  }

  private rememberActive(state: ClaudeLocalAccountsState): void {
    if (!this.configs || this.configs.some((config) => !config.known)) return;
    const file = path.join(this.accountsDir, ACTIVE_FILE);
    let previous: { chosenEmail?: unknown; pickedHere?: unknown } = {};
    try {
      previous = JSON.parse(fs.readFileSync(file, "utf8")) as { chosenEmail?: unknown; pickedHere?: unknown };
    } catch {}
    const pickedHere = this.pickedHere === undefined ? text(previous.pickedHere) : this.pickedHere;
    const chosenEmail = this.options.engineAccounts.settings()
      ? state.chosenEmail
      : text(previous.chosenEmail);
    const active = this.configs.find((config) => config.configId === state.activeConfigId);
    const record = {
      configId: state.activeConfigId,
      ...(active?.email ? { email: active.email } : {}),
      ...(chosenEmail ? { chosenEmail } : {}),
      ...(pickedHere ? { pickedHere } : {}),
      ...(this.rejected.size ? { rejected: Object.fromEntries(this.rejected) } : {}),
    };
    try {
      if (JSON.stringify(previous) === JSON.stringify(record)) return;
      fs.mkdirSync(this.accountsDir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch {}
  }

  private async reportIfChanged(): Promise<void> {
    if (!this.configs) return;
    if (this.reporting) {
      this.reportAgain = true;
      return;
    }
    const settings = this.options.engineAccounts.settings();
    if (!this.options.engineAccounts.isSignedIn() || !settings) return;
    if (!this.configsFull) {
      void this.refresh().catch(() => undefined);
      return;
    }
    if (this.configs.some((config) => !config.known)) return;
    const logins = new Map<string, ClaudeLocalLogin>();
    for (const config of this.configs) {
      const email = lower(config.email);
      if (!config.loggedIn || !email || logins.has(email)) continue;
      logins.set(email, {
        email: config.email!,
        ...(config.plan ? { plan: config.plan } : {}),
        ...(config.isDefault ? { isDefault: true } : {}),
      });
    }
    const list = [...logins.values()].sort((a, b) => a.email.localeCompare(b.email));
    const deviceId = await this.loadDeviceId();
    if (!deviceId) return;
    const perPlace = settings.connections.some((connection) =>
      (connection.places ?? []).some((place) => place.active !== undefined),
    );
    const loginKey = (email: string, isDefault: boolean | undefined) =>
      perPlace && isDefault ? `${email}\u0000default` : email;
    const recorded = new Set(
      settings.connections.flatMap((connection) => {
        const email = connection.provider === "anthropic" ? lower(connection.email) : undefined;
        if (!email) return [];
        const here = (connection.places ?? []).find(
          (place) => place.kind === "device" && place.deviceId === deviceId,
        );
        return here?.kind === "device" ? [loginKey(email, here.isDefault)] : [];
      }),
    );
    const reported = [...logins].map(([email, login]) => loginKey(email, login.isDefault));
    const devicePlace = settings.claude?.places.find(
      (place) => place.kind === "device" && place.deviceId === deviceId,
    );
    const deviceKnown =
      !settings.claude || (devicePlace !== undefined && devicePlace.cliInstalled === this.cliInstalled);
    if (
      deviceKnown &&
      recorded.size === reported.length &&
      reported.every((key) => recorded.has(key))
    ) {
      return;
    }
    const key = JSON.stringify({ list, cliInstalled: this.cliInstalled });
    const now = steadyNow();
    if (this.lastSent?.key === key && now - this.lastSent.at < REPORT_SETTLE_MS) return;
    if (this.lastFailed?.key === key && now - this.lastFailed.at < REPORT_RETRY_MIN_INTERVAL_MS) {
      return;
    }
    this.reporting = true;
    try {
      const deviceName = hostname().trim().replace(/\.(local|localdomain|lan|home)$/i, "");
      await this.options.engineAccounts.reportClaudeLogins({
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        logins: list,
        cliInstalled: this.cliInstalled,
      });
      this.lastSent = { key, at: steadyNow() };
      this.lastFailed = null;
    } catch (error) {
      this.lastFailed = { key, at: steadyNow() };
      console.warn(
        `[claude-accounts] reporting logins failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.reporting = false;
      if (this.reportAgain) {
        this.reportAgain = false;
        void this.reportIfChanged();
      }
    }
  }
}
