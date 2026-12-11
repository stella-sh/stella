import path from "path";
import os from "os";
import { getDangerousCommandReason } from "./schemas.js";
import { resolveHomeRelative } from "./home-path.js";

export const isDangerousCommand = getDangerousCommandReason;

const BLOCKED_WRITE_PATH_PREFIXES: string[] = (() => {
  const prefixes: string[] = [
    "/etc/",
    "/etc",
    "/usr/",
    "/usr",
    "/bin/",
    "/bin",
    "/sbin/",
    "/sbin",
    "/boot/",
    "/boot",
    "/sys/",
    "/sys",
    "/proc/",
    "/proc",
    "/private/etc/",
    "/private/etc",
    "/private/var/",
    "/private/var",
  ];

  if (typeof process !== "undefined" && process.platform === "win32") {
    prefixes.push(
      "c:/windows/",
      "c:/windows",
      "c:/program files/",
      "c:/program files",
      "c:/program files (x86)/",
      "c:/program files (x86)",
    );

    prefixes.push("c:/windows/system32/", "c:/windows/system32");
  }

  return prefixes;
})();

const BLOCKED_HOME_DIRECTORIES = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  path.join(".config", "gh"),
  path.join(".config", "gcloud"),
  path.join("Library", "Keychains"),
];

const BLOCKED_DEVICE_PATHS = new Set([
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/full",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/tty",
  "/dev/console",
  "/dev/fd/0",
  "/dev/fd/1",
  "/dev/fd/2",
]);

const SENSITIVE_HOME_FILES = [
  ".ssh/authorized_keys",
  ".ssh/id_rsa",
  ".ssh/id_ed25519",
  ".ssh/config",
  ".bashrc",
  ".zshrc",
  ".profile",
  ".bash_profile",
  ".zprofile",
  ".netrc",
  ".pgpass",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "Library/Preferences/com.apple.security.plist",
];

const STELLA_CREDENTIAL_FILES = [
  ".env",
  "auth.json",
  "auth.lock",
  "config.json",
  "preferences.json",
  "connectors/.credentials.json",
  "connectors/.credentials.json.lock",
  "connectors/.credentials.json.lock.sqlite",
];

const normalizePath = (filePath: string): string => {
  const expanded = resolveHomeRelative(filePath);
  const resolved = path.resolve(expanded);
  return resolved.replace(/\\/g, "/").toLowerCase();
};

const normalizePrefix = (prefix: string): string =>
  normalizePath(prefix).replace(/\/+$/u, "");

const matchesNormalizedPrefix = (
  normalized: string,
  normalizedPrefix: string,
): boolean =>
  normalized === normalizedPrefix ||
  (normalized.length > normalizedPrefix.length &&
    normalized.charCodeAt(normalizedPrefix.length) === 47 &&
    normalized.startsWith(normalizedPrefix));

const NORMALIZED_BLOCKED_WRITE_PREFIXES: readonly string[] = [
  ...new Set(BLOCKED_WRITE_PATH_PREFIXES.map(normalizePrefix)),
];

const STELLA_CREDENTIAL_SUBDIRS = ["mcp-tokens", "pairing", "skills/.hub"];

type BlockedPathContextCache = {
  credentialExact: Set<string>;
  credentialPrefixes: string[];
  homeBlockedPrefixes: string[];
};

const BLOCKED_PATH_CACHE_MAX = 32;
const blockedPathCache = new Map<string, BlockedPathContextCache>();

const getBlockedPathRules = (
  home: string,
  defaultHome: string,
  context?: { stellaDataDir?: string; stellaAppDir?: string },
): BlockedPathContextCache => {
  const envDataDir = process.env.STELLA_DATA_DIR ?? "";
  const ctxDataDir = context?.stellaDataDir ?? "";
  const ctxAppDir = context?.stellaAppDir ?? "";
  const cacheKey = `${home}\0${defaultHome}\0${envDataDir}\0${ctxDataDir}\0${ctxAppDir}`;
  const cached = blockedPathCache.get(cacheKey);
  if (cached) return cached;

  const credentialExact = new Set<string>();
  for (const rel of SENSITIVE_HOME_FILES) {
    credentialExact.add(normalizePath(path.join(home, rel)));
  }

  const stellaHomes = [
    ctxDataDir,
    envDataDir,
    path.join(defaultHome, ".stella"),
    ctxAppDir,
  ].filter((entry) => Boolean(entry && entry.trim()));
  const uniqueHomes = [...new Set(stellaHomes.map((entry) => path.resolve(entry)))];
  const credentialPrefixes: string[] = [];
  for (const dir of uniqueHomes) {
    for (const rel of STELLA_CREDENTIAL_FILES) {
      credentialExact.add(normalizePath(path.join(dir, rel)));
    }
    for (const rel of STELLA_CREDENTIAL_SUBDIRS) {
      credentialPrefixes.push(normalizePrefix(path.join(dir, rel)));
    }
  }

  const homeBlockedPrefixes = BLOCKED_HOME_DIRECTORIES.map((entry) =>
    normalizePrefix(path.join(home, entry)),
  );

  const rules: BlockedPathContextCache = {
    credentialExact,
    credentialPrefixes,
    homeBlockedPrefixes,
  };
  if (blockedPathCache.size >= BLOCKED_PATH_CACHE_MAX) blockedPathCache.clear();
  blockedPathCache.set(cacheKey, rules);
  return rules;
};

const PROC_FD_DEVICE_RE = /^\/proc\/\d+\/fd\/[0-2]$/u;

const isBlockedDevice = (normalized: string): boolean => {
  if (BLOCKED_DEVICE_PATHS.has(normalized)) return true;
  return normalized.startsWith("/proc/") && PROC_FD_DEVICE_RE.test(normalized);
};

export const isBlockedPath = (
  filePath: string,
  context?: {
    stellaDataDir?: string;
    stellaAppDir?: string;
    toolProcessIdentity?: { home: string };
  },
): string | null => {
  const normalized = normalizePath(filePath);
  if (isBlockedDevice(normalized)) {
    return "Path blocked: device files that can block or produce infinite output are not available to file tools.";
  }

  const defaultHome = os.homedir();
  const home = context?.toolProcessIdentity?.home ?? defaultHome;
  const rules = getBlockedPathRules(home, defaultHome, context);

  if (rules.credentialExact.has(normalized)) {
    return "Path blocked: credential, token, or internal Stella state files are not available to file tools.";
  }
  for (let i = 0; i < rules.credentialPrefixes.length; i++) {
    if (matchesNormalizedPrefix(normalized, rules.credentialPrefixes[i]!)) {
      return "Path blocked: credential, token, or internal Stella state files are not available to file tools.";
    }
  }

  for (let i = 0; i < NORMALIZED_BLOCKED_WRITE_PREFIXES.length; i++) {
    if (matchesNormalizedPrefix(normalized, NORMALIZED_BLOCKED_WRITE_PREFIXES[i]!)) {
      return "Path blocked: file operations in system directories are not allowed for safety.";
    }
  }
  for (let i = 0; i < rules.homeBlockedPrefixes.length; i++) {
    if (matchesNormalizedPrefix(normalized, rules.homeBlockedPrefixes[i]!)) {
      return "Path blocked: file operations in system directories are not allowed for safety.";
    }
  }

  return null;
};
