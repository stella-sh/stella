import fs from "node:fs";
import path from "node:path";
import { createOsCryptSafeStorage } from "@stella/node-shared/shared/os-crypt.js";
import {
  DESKTOP_AUTH_BACKEND_URL_KEY,
  DESKTOP_AUTH_ORIGIN,
  DESKTOP_AUTH_STORAGE_FILE,
  DESKTOP_AUTH_STORAGE_SCOPE,
  DESKTOP_AUTH_TOKEN_KEY,
  DESKTOP_SERVER_ID_PATTERN,
} from "@stella/contracts/desktop/auth-storage";
import {
  protectValue,
  setProtectedStorageProviderOverride,
  unprotectValue,
} from "@stella/node-shared/shared/protected-storage.js";

export type DesktopSession =
  | { ok: true; backendUrl: string; authToken: string }
  | { ok: false; backendUrl: string | null; reason: "signed_out" | "rejected" | "unreachable" | "http" };

const authFile = (userData: string, serverId: string | null) =>
  serverId && DESKTOP_SERVER_ID_PATTERN.test(serverId)
    ? path.join(userData, "servers", serverId, DESKTOP_AUTH_STORAGE_FILE)
    : path.join(userData, DESKTOP_AUTH_STORAGE_FILE);

const readStored = (file: string): Record<string, string> => {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
};

const mintSessionToken = async (userData: string, options: {
  serverId?: string | null;
  backendUrl?: string | null;
}): Promise<DesktopSession> => {
  const file = authFile(userData, options.serverId ?? null);
  const stored = readStored(file);
  const read = (key: string) => {
    const encoded = stored[key];
    return encoded ? unprotectValue(DESKTOP_AUTH_STORAGE_SCOPE, encoded)?.trim() || "" : "";
  };
  const bearer = read(DESKTOP_AUTH_TOKEN_KEY);
  const backendUrl = (options.backendUrl?.trim() || read(DESKTOP_AUTH_BACKEND_URL_KEY)).replace(/\/+$/, "") || null;
  if (!bearer || !backendUrl) return { ok: false, backendUrl, reason: "signed_out" };
  let response: Response;
  try {
    response = await fetch(`${backendUrl}/api/auth/token`, {
      headers: {
        accept: "application/json",
        origin: DESKTOP_AUTH_ORIGIN,
        "user-agent": `Stella Desktop (${process.platform === "darwin" ? "Macintosh" : process.platform === "win32" ? "Windows" : "Linux"})`,
        authorization: `Bearer ${bearer}`,
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, backendUrl, reason: "unreachable" };
  }
  const rotated = response.headers.get("set-auth-token")?.trim();
  if (rotated && rotated !== bearer) {
    try {
      const next = { ...stored, [DESKTOP_AUTH_TOKEN_KEY]: protectValue(DESKTOP_AUTH_STORAGE_SCOPE, rotated) };
      const staging = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(staging, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(staging, file);
    } catch {}
  }
  if (response.status === 401 || response.status === 403) return { ok: false, backendUrl, reason: "rejected" };
  if (!response.ok) return { ok: false, backendUrl, reason: "http" };
  const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
  const authToken = typeof body?.token === "string" ? body.token.trim() : "";
  return authToken ? { ok: true, backendUrl, authToken } : { ok: false, backendUrl, reason: "http" };
};

export type DesktopProfile = {
  mintSessionToken: (options: { serverId?: string | null; backendUrl?: string | null }) => Promise<DesktopSession>;
};

export const openDesktopProfile = (userData: string, appName = "Stella"): DesktopProfile => {
  setProtectedStorageProviderOverride(
    createOsCryptSafeStorage({ getName: () => appName, getUserData: () => userData }),
  );
  return { mintSessionToken: (options) => mintSessionToken(userData, options) };
};
