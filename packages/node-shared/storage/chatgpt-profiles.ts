import { serverNow } from "@stella/contracts/server-clock";
import path from "path";
import {
  CHATGPT_UNUSABLE_REFRESH_CODES,
  ChatGptError,
  chatGptAccessExpiry,
  chatGptAccessFingerprint,
  createChatGptHostId,
  hasChatGptPlanUsage,
  isChatGptHostId,
  type ChatGptProfileSummary,
  type ChatGptProfilesState,
  type ChatGptRegistration,
} from "@stella/contracts/chatgpt-siwc";
import {
  listChatGptModelsWithRenewal,
  refreshChatGptTokens,
  revokeChatGptRefreshToken,
} from "@stella/contracts/chatgpt-siwc-flows";
import type { ChatGptSavedRegistration } from "@stella/contracts/chatgpt-siwc";
import { chatGptPlanTypeOfIdToken, chatGptTierOfModels } from "@stella/contracts/always-on";
import { protectValue, readProtectedValue } from "../shared/protected-storage.js";
import { readPrivateJsonFileSync, writePrivateFileSync } from "../shared/private-fs.js";
import { withFileMutex } from "../shared/file-mutex.js";
import { sleep } from "../shared/effect-timers.js";

const PROFILES_FILE = "chatgpt_profiles.json";
const SECRET_SCOPE = "chatgpt-profile";
const REFRESH_WINDOW_MS = 5 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;

type StoredProfile = {
  id: string;
  label: string;
  clientId: string;
  subject?: string;
  email?: string;
  name?: string;
  status: Exclude<ChatGptProfileSummary["status"], "checking">;
  accessRefused?: boolean;
  planUsage: boolean;
  /** `chatgpt_plan_type` from the latest id token; null when it carried none, absent before Stella kept it. */
  planType?: string | null;
  /** The tier read from the account's model list when its id token names no plan (`chatGptTierOfModels`). */
  modelsTier?: "paid" | "free";
  modelsTierAt?: number;
  secretsProtected?: string;
  createdAt: number;
  updatedAt: number;
};

type ProfileSecrets = {
  previousAccessFingerprint?: string;
  access: string;
  refresh: string;
  idToken: string;
  expiresAt: number;
  earliestRefreshAt?: number;
  scopes: string[];
};

type ProfilesFile = {
  version: 1;
  hostId: string;
  activeProfileId?: string;
  profiles: StoredProfile[];
};

const filePath = (stellaAppDir: string) => path.join(stellaAppDir, PROFILES_FILE);

const readFile = (stellaAppDir: string, initialize = false): ProfilesFile => {
  const read = readPrivateJsonFileSync(filePath(stellaAppDir));
  const parsed = (read.kind === "ok" ? read.value : read.kind === "damaged" ? read.recovered : undefined) as
    | ProfilesFile
    | undefined;
  if (parsed?.version === 1 && isChatGptHostId(parsed.hostId) && Array.isArray(parsed.profiles)) {
    return {
      version: 1,
      hostId: parsed.hostId,
      ...(parsed.activeProfileId ? { activeProfileId: parsed.activeProfileId } : {}),
      profiles: parsed.profiles,
    };
  }
  if (read.kind !== "missing") throw new Error("Couldn't read the saved ChatGPT sign-ins. The file was left intact.");
  const fresh: ProfilesFile = {
    version: 1,
    hostId: createChatGptHostId(),
    profiles: [],
  };
  if (initialize) writeFile(stellaAppDir, fresh);
  return fresh;
};
const writeFile = (stellaAppDir: string, file: ProfilesFile): void => {
  const target = filePath(stellaAppDir);
  writePrivateFileSync(target, JSON.stringify(file, null, 2));
};

const secretScope = (profileId: string) => `${SECRET_SCOPE}:${profileId}`;

const readSecretsOf = (
  profile: StoredProfile,
): { secrets: ProfileSecrets } | { problem: "undecryptable" | "unavailable" | "none" } => {
  if (!profile.secretsProtected) return { problem: "none" };
  const read = readProtectedValue(secretScope(profile.id), profile.secretsProtected);
  if (!read.ok) return { problem: read.reason };
  try {
    const parsed = JSON.parse(read.value) as ProfileSecrets;
    return parsed && typeof parsed.access === "string" && typeof parsed.refresh === "string"
      ? { secrets: parsed }
      : { problem: "undecryptable" };
  } catch {
    return { problem: "undecryptable" };
  }
};

const readSecrets = (profile: StoredProfile): ProfileSecrets | null => {
  const read = readSecretsOf(profile);
  return "secrets" in read ? read.secrets : null;
};
const protectSecrets = (profileId: string, secrets: ProfileSecrets): string =>
  protectValue(secretScope(profileId), JSON.stringify(secrets));

const isServable = (profile: StoredProfile): boolean =>
  profile.status === "signed_in" && profile.planUsage && Boolean(profile.secretsProtected);

const activeProfile = (file: ProfilesFile): StoredProfile | undefined => {
  const servable = file.profiles.filter(isServable);
  return servable.find((profile) => profile.id === file.activeProfileId) ?? servable[0] ??
    file.profiles.find((profile) => profile.status === "reauth_required" && !profile.accessRefused && profile.planUsage && profile.secretsProtected);
};

// A saved registration isn't proof the access token can be used. Only the local keeper
// opens the credential; neither the token nor its expiry is part of the UI snapshot.
const profileStatus = (dir: string, profile: StoredProfile, revisit?: (delay: number) => void): ChatGptProfileSummary["status"] => {
  if (profile.status === "signed_out" || !profile.planUsage) return profile.status;
  // Invalid refresh grants drop their secrets. A refused replacement retains its
  // refresh token for explicit revocation only. Neither is a reason to retry.
  if (!profile.secretsProtected || (profile.status === "reauth_required" && profile.accessRefused)) return "reauth_required";
  const read = currentSecrets(dir, profile);
  if (!("secrets" in read)) {
    if (read.problem !== "unavailable") return "reauth_required";
    revisit?.(60_000);
    return "checking";
  }
  const { usable, remaining } = needsRenewal(read.secrets, serverNow());
  if (!usable || profile.accessRefused || profile.status !== "signed_in") {
    // Only the desktop watcher drives background renewals. Passive status reads stay local.
    if (revisit) {
      revisit(60_000);
      void accessForProfile(dir, profile).catch(() => undefined);
    }
    return "checking";
  }
  revisit?.(remaining);
  return "signed_in";
};

const summary = (dir: string, file: ProfilesFile, profile: StoredProfile, revisit?: (delay: number) => void): ChatGptProfileSummary => ({
  id: profile.id,
  label: profile.label,
  clientId: profile.clientId,
  ...(profile.email ? { email: profile.email } : {}),
  ...(profile.name ? { name: profile.name } : {}),
  active: activeProfile(file)?.id === profile.id,
  status: profileStatus(dir, profile, revisit),
  planUsage: profile.planUsage,
  updatedAt: profile.updatedAt,
});

const mutate = <T>(dir: string, change: () => T): Promise<T> =>
  withFileMutex(path.join(dir, PROFILES_FILE + ".write.lock"), async () => change());

export const getChatGptHostId = (stellaAppDir: string): Promise<string> =>
  mutate(stellaAppDir, () => readFile(stellaAppDir, true).hostId);

/** Match the actual request to the active registration without opening any login secrets. */
export const activeChatGptEmail = (dir: string, access: string): string | undefined => {
  try {
    const profile = activeProfile(readFile(dir));
    const claims = JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString());
    if (profile && isServable(profile) && profile.subject && profile.subject === claims.sub && profile.clientId === claims.client_id) {
      return profile.email?.trim().toLowerCase();
    }
  } catch { /* Missing or unverifiable sign-in. */ }
  return undefined;
};

export const listChatGptProfiles = (stellaAppDir: string, revisit?: (delay: number) => void): ChatGptProfilesState => {
  const file = readFile(stellaAppDir);
  return { profiles: file.profiles.map((profile) => summary(stellaAppDir, file, profile, revisit)) };
};

// Credential discovery must still route a request to the keeper when a renewal is due.
export const hasSavedChatGptProfile = (stellaAppDir: string): boolean => {
  try {
    return Boolean(activeProfile(readFile(stellaAppDir)));
  } catch (error) {
    console.warn("[chatgpt] Couldn't read the saved ChatGPT sign-ins.", error);
    return false;
  }
};

export const hasUsableChatGptProfile = (dir: string): boolean => {
  try {
    const profile = activeProfile(readFile(dir));
    return !!profile && profileStatus(dir, profile) === "signed_in";
  } catch {
    return false;
  }
};

const findProfile = (file: ProfilesFile, profileId: string): StoredProfile => {
  const profile = file.profiles.find((entry) => entry.id === profileId);
  if (!profile) throw new Error("That ChatGPT account isn't saved on this computer anymore.");
  return profile;
};

export const savedChatGptRegistration = (
  stellaAppDir: string,
  profileId: string,
): ChatGptSavedRegistration => {
  const profile = findProfile(readFile(stellaAppDir), profileId);
  const idToken = readSecrets(profile)?.idToken;
  return {
    clientId: profile.clientId,
    ...(profile.subject ? { subject: profile.subject } : {}),
    ...(idToken && profile.status !== "signed_out" ? { idTokenHint: idToken } : {}),
    ...(profile.email ? { email: profile.email } : {}),
  };
};

export const chatGptProfileIdForClient = (stellaAppDir: string, clientId: string): string | null =>
  readFile(stellaAppDir).profiles.find((profile) => profile.clientId === clientId)?.id ?? null;

export const beginChatGptRegistration = (stellaAppDir: string, clientId: string): Promise<string> =>
  mutate(stellaAppDir, () => {
    const file = readFile(stellaAppDir);
    const existing = file.profiles.find((profile) => profile.clientId === clientId);
    if (existing) return existing.id;
    const now = Date.now();
    const id = crypto.randomUUID().replaceAll("-", "");
    file.profiles.push({
      id,
      label: "ChatGPT",
      clientId,
      status: "reauth_required",
      planUsage: false,
      createdAt: now,
      updatedAt: now,
    });
    writeFile(stellaAppDir, file);
    return id;
  });

export const saveChatGptRegistration = (
  stellaAppDir: string,
  registration: ChatGptRegistration,
): Promise<ChatGptProfileSummary> =>
  mutate(stellaAppDir, () => {
    const file = readFile(stellaAppDir);
    const now = Date.now();
    let profile = file.profiles.find((entry) => entry.clientId === registration.clientId);
    if (!profile) {
      profile = {
        id: crypto.randomUUID().replaceAll("-", ""),
        label: "ChatGPT",
        clientId: registration.clientId,
        status: "signed_in",
        planUsage: false,
        createdAt: now,
        updatedAt: now,
      };
      file.profiles.push(profile);
    }
    delete profile.accessRefused;
    profile.subject = registration.subject;
    profile.label = registration.email ?? registration.name ?? "ChatGPT";
    if (registration.email) profile.email = registration.email;
    if (registration.name) profile.name = registration.name;
    profile.status = "signed_in";
    profile.planUsage = registration.planUsage;
    profile.planType = chatGptPlanTypeOfIdToken(registration.idToken) ?? null;
    profile.secretsProtected = protectSecrets(profile.id, {
      access: registration.tokens.access,
      refresh: registration.tokens.refresh,
      idToken: registration.idToken,
      expiresAt: registration.tokens.expiresAt,
      ...(registration.tokens.earliestRefreshAt !== undefined
        ? { earliestRefreshAt: registration.tokens.earliestRefreshAt }
        : {}),
      scopes: registration.tokens.scopes,
    });
    profile.updatedAt = now;
    if (registration.planUsage) file.activeProfileId = profile.id;
    writeFile(stellaAppDir, file);
    return summary(stellaAppDir, file, profile);
  });

export const setActiveChatGptProfile = (stellaAppDir: string, profileId: string): Promise<void> =>
  mutate(stellaAppDir, () => {
    const file = readFile(stellaAppDir);
    const profile = findProfile(file, profileId);
    if (!isServable(profile)) throw new Error("Sign in to this ChatGPT account first.");
    file.activeProfileId = profile.id;
    writeFile(stellaAppDir, file);
  });

const markSignIn = (
  dir: string, id: string, basedOn: string | undefined, status: "signed_in" | "reauth_required", drop = false,
): Promise<boolean> => mutate(dir, () => {
  const file = readFile(dir);
  const profile = file.profiles.find((entry) => entry.id === id);
  if (!profile || profile.secretsProtected !== basedOn) return false;
  if (drop) delete profile.secretsProtected;
  profile.status = status;
  profile.updatedAt = Date.now();
  writeFile(dir, file);
  return true;
});

const disconnect = async (dir: string, id: string, remove: boolean): Promise<{ revoked: boolean }> => {
  const { revoke, hadSecret } = await withFileMutex(lockPath(dir), async () => mutate(dir, () => {
    const file = readFile(dir);
    const profile = findProfile(file, id);
    const read = currentSecrets(dir, profile);
    const hadSecret = Boolean(profile.secretsProtected);
    if (remove) {
      file.profiles = file.profiles.filter((entry) => entry !== profile);
      if (file.activeProfileId === id) delete file.activeProfileId;
    } else {
      delete profile.secretsProtected;
      profile.status = "signed_out";
      profile.updatedAt = Date.now();
    }
    writeFile(dir, file);
    renewedHere.delete(profileKey(dir, id));
    return { hadSecret, revoke: "secrets" in read ? { clientId: profile.clientId, refreshToken: read.secrets.refresh } : undefined };
  }));
  return { revoked: revoke ? await revokeChatGptRefreshToken(revoke) : !hadSecret };
};

export const signOutChatGptProfile = (dir: string, id: string) => disconnect(dir, id, false);
export const removeChatGptProfile = (dir: string, id: string) => disconnect(dir, id, true);

const refreshing = new Map<string, Promise<string | null>>();
const profileKey = (dir: string, id: string) => path.join(path.resolve(dir), id);
const renewedHere = new Map<string, { basedOn: string | undefined; secrets: ProfileSecrets }>();
const RETRY_RENEWAL_MS = 1_500;

const lockPath = (stellaAppDir: string) => path.join(stellaAppDir, `${PROFILES_FILE}.lock`);

const transient = (error: unknown): boolean =>
  !(error instanceof ChatGptError) || error.retryable || (error.status !== undefined && error.status >= 500);

const unusableRefresh = (error: unknown): boolean =>
  error instanceof ChatGptError &&
  (CHATGPT_UNUSABLE_REFRESH_CODES.has(error.code) || error.code === "invalid_client" || error.code === "account_mismatch");

const currentSecrets = (dir: string, profile: StoredProfile): ReturnType<typeof readSecretsOf> => {
  const key = profileKey(dir, profile.id);
  const held = renewedHere.get(key);
  if (held && held.basedOn === profile.secretsProtected) return { secrets: held.secrets };
  if (held) renewedHere.delete(key);
  return readSecretsOf(profile);
};

const saveRenewed = async (
  dir: string, profileId: string, basedOn: string | undefined, secrets: ProfileSecrets,
): Promise<boolean> => {
  const key = profileKey(dir, profileId);
  renewedHere.set(key, { basedOn, secrets });
  try {
    return await mutate(dir, () => {
      const latest = readFile(dir);
      const current = latest.profiles.find((entry) => entry.id === profileId);
      if (!current || current.secretsProtected !== basedOn) {
        renewedHere.delete(key);
        return false;
      }
      current.secretsProtected = protectSecrets(profileId, secrets);
      delete current.accessRefused;
      current.status = "signed_in";
      current.planUsage = hasChatGptPlanUsage(secrets.scopes);
      current.planType = chatGptPlanTypeOfIdToken(secrets.idToken) ?? null;
      current.updatedAt = Date.now();
      writeFile(dir, latest);
      renewedHere.delete(key);
      return true;
    });
  } catch (error) {
    console.warn("[chatgpt] Couldn't save the renewed ChatGPT sign-in; this Stella keeps using it.", error);
    return true;
  }
};

const needsRenewal = (secrets: ProfileSecrets, now: number) => {
  const expiresAt = Math.min(secrets.expiresAt, chatGptAccessExpiry(secrets.access) ?? Number.POSITIVE_INFINITY);
  const remaining = expiresAt - EXPIRY_MARGIN_MS - now;
  const usable = remaining > 0;
  const due =
    expiresAt - REFRESH_WINDOW_MS <= now &&
    (secrets.earliestRefreshAt === undefined || secrets.earliestRefreshAt <= now || !usable);
  return { usable, due, remaining };
};

/**
 * Renews the active sign-in under a lock every Stella process on this computer shares (OpenAI rotates the refresh
 * token on each renewal, so two renewals of one token must never race), re-reading it first: another process may
 * already have renewed it. The renewed tokens are kept even when writing them fails, since the old ones are spent.
 */
const renew = async (
  stellaAppDir: string,
  profileId: string,
  refused: string | undefined,
  final: boolean,
): Promise<string | null> =>
  await withFileMutex(lockPath(stellaAppDir), async () => {
    const profile = readFile(stellaAppDir).profiles.find((entry) => entry.id === profileId);
    if (!profile || !isServable(profile)) return null;
    const read = currentSecrets(stellaAppDir, profile);
    if (!("secrets" in read)) return null;
    const secrets = read.secrets;
    const { usable, due } = needsRenewal(secrets, serverNow());
    const fingerprint = await chatGptAccessFingerprint(secrets.access);
    if (refused && refused !== fingerprint && refused !== secrets.previousAccessFingerprint) return null;
    // Keep a rejected access token out of circulation even across restarts or a
    // temporary renewal outage. Never invalidate a newer registration.
    if (fingerprint === refused && (!profile.accessRefused || final)) {
      await mutate(stellaAppDir, () => {
        const file = readFile(stellaAppDir);
        const current = file.profiles.find((p) => p.id === profileId);
        if (!current || current.secretsProtected !== profile.secretsProtected) return;
        current.accessRefused = true;
        if (final) current.status = "reauth_required";
        writeFile(stellaAppDir, file);
      });
    }
    if (final) return null;
    if (usable && !due && fingerprint !== refused && !profile.accessRefused) {
      if (renewedHere.has(profileKey(stellaAppDir, profileId)) &&
          !(await saveRenewed(stellaAppDir, profileId, profile.secretsProtected, secrets))) return null;
      return hasChatGptPlanUsage(secrets.scopes) ? secrets.access : null;
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        const tokens = await refreshChatGptTokens({
          clientId: profile.clientId,
          refreshToken: secrets.refresh,
          scopes: secrets.scopes,
          subject: profile.subject ?? "",
        });
        const renewed: ProfileSecrets = {
          previousAccessFingerprint: fingerprint,
          access: tokens.access,
          refresh: tokens.refresh,
          idToken: tokens.idToken ?? secrets.idToken,
          expiresAt: tokens.expiresAt,
          ...(tokens.earliestRefreshAt !== undefined ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
          scopes: tokens.scopes,
        };
        const kept = await saveRenewed(stellaAppDir, profile.id, profile.secretsProtected, renewed);
        return kept && hasChatGptPlanUsage(tokens.scopes) ? tokens.access : null;
      } catch (error) {
        if (unusableRefresh(error)) {
          renewedHere.delete(profileKey(stellaAppDir, profile.id));
          await markSignIn(stellaAppDir, profile.id, profile.secretsProtected, "reauth_required", true);
          return null;
        }
        if (attempt < 2 && transient(error)) {
          await sleep(RETRY_RENEWAL_MS);
          continue;
        }
        console.warn("[chatgpt] Couldn't renew the ChatGPT sign-in.", error instanceof Error ? error.message : error);
        const current = activeProfile(readFile(stellaAppDir));
        return !current?.accessRefused && refused === undefined && current?.id === profileId && current.secretsProtected === profile.secretsProtected &&
          needsRenewal(secrets, serverNow()).usable && hasChatGptPlanUsage(secrets.scopes) ? secrets.access : null;
      }
    }
  });

export const getChatGptAccessToken = async (
  stellaAppDir: string,
  options: { forceRefresh?: boolean; refusedFingerprint?: string } = {},
): Promise<string | null> => {
  let profile: StoredProfile | undefined;
  try {
    profile = activeProfile(readFile(stellaAppDir));
  } catch (error) {
    console.warn("[chatgpt] Couldn't read the saved ChatGPT sign-ins.", error);
    return null;
  }
  return profile ? accessForProfile(stellaAppDir, profile, options) : null;
};

const accessForProfile = async (
  stellaAppDir: string,
  profile: StoredProfile,
  options: { forceRefresh?: boolean; refusedFingerprint?: string } = {},
): Promise<string | null> => {
  const read = currentSecrets(stellaAppDir, profile);
  if (!("secrets" in read)) {
    if (read.problem === "undecryptable" && profile.status !== "reauth_required") {
      await markSignIn(stellaAppDir, profile.id, profile.secretsProtected, "reauth_required");
    }
    return null;
  }
  if (profile.status !== "signed_in" &&
      !(await markSignIn(stellaAppDir, profile.id, profile.secretsProtected, "signed_in"))) return null;
  const { usable, due } = needsRenewal(read.secrets, serverNow());
  if (usable && !due && !profile.accessRefused && !options.forceRefresh && !options.refusedFingerprint && !renewedHere.has(profileKey(stellaAppDir, profile.id))) return read.secrets.access;
  const final = !!options.refusedFingerprint && !options.forceRefresh;
  const refused = options.refusedFingerprint ?? (options.forceRefresh || profile.accessRefused
    ? await chatGptAccessFingerprint(read.secrets.access)
    : undefined);
  const key = `${profileKey(stellaAppDir, profile.id)}:${refused ?? ""}:${final}`;
  const pending = refreshing.get(key);
  if (pending) return await pending;
  const run = renew(stellaAppDir, profile.id, refused, final)
    .catch((error: unknown) => {
      console.warn("[chatgpt] ChatGPT sign-in renewal failed.", error instanceof Error ? error.message : error);
      return null;
    })
    .finally(() => refreshing.delete(key));
  refreshing.set(key, run);
  return await run;
};

/** The plan type kept with the ChatGPT sign-in Stella uses on this computer, without reading its tokens. */
export const storedChatGptPlanType = (stellaAppDir: string): string | undefined => {
  try {
    const profile = activeProfile(readFile(stellaAppDir));
    return profile?.status === "signed_in" ? (profile.planType ?? profile.modelsTier ?? undefined) : undefined;
  } catch {
    return undefined;
  }
};

export const listLocalChatGptModels = (dir: string, access: string, signal?: AbortSignal) =>
  listChatGptModelsWithRenewal(access, async (refused, final) => getChatGptAccessToken(dir, {
    forceRefresh: !final, refusedFingerprint: await chatGptAccessFingerprint(refused),
  }), { signal });

const MODELS_TIER_FRESH_MS = 24 * 60 * 60_000;
const MODELS_TIER_RETRY_MS = 60 * 60_000;
const readingTier = new Map<string, Promise<"paid" | "free" | undefined>>();

const readModelsTier = (stellaAppDir: string, profile: StoredProfile): Promise<"paid" | "free" | undefined> => {
  const key = `${stellaAppDir}\0${profile.id}`;
  const pending = readingTier.get(key);
  if (pending) return pending;
  const run = (async () => {
    const token = await getChatGptAccessToken(stellaAppDir).catch(() => null);
    const tier = token
      ? chatGptTierOfModels(await listLocalChatGptModels(stellaAppDir, token, AbortSignal.timeout(10_000)).catch(() => []))
      : undefined;
    const { id, secretsProtected: basedOn } = profile;
    await mutate(stellaAppDir, () => {
      const file = readFile(stellaAppDir);
      const current = file.profiles.find((entry) => entry.id === id);
      if (!current || current.secretsProtected !== basedOn) return;
      if (tier) current.modelsTier = tier;
      current.modelsTierAt = tier ? Date.now() : Date.now() - MODELS_TIER_FRESH_MS + MODELS_TIER_RETRY_MS;
      writeFile(stellaAppDir, file);
    }).catch(() => undefined);
    return tier ?? profile.modelsTier;
  })().finally(() => readingTier.delete(key));
  readingTier.set(key, run);
  return run;
};

/**
 * The plan type of the ChatGPT sign-in Stella uses on this computer: OpenAI's `chatgpt_plan_type` from its id token
 * (Sign in with ChatGPT tokens carry none today), else "paid" or "free" from the account's model list, read at most
 * daily. Reading tokens needs the protected storage of Stella's main process.
 */
export const activeChatGptPlanType = async (stellaAppDir: string): Promise<string | undefined> => {
  let profile: StoredProfile | undefined;
  try {
    profile = activeProfile(readFile(stellaAppDir));
  } catch {
    return undefined;
  }
  if (!profile || profile.status !== "signed_in") return undefined;
  if (profile.planType) return profile.planType;
  if (profile.planType === undefined) {
    const read = currentSecrets(stellaAppDir, profile);
    if (!("secrets" in read)) return undefined;
    const planType = chatGptPlanTypeOfIdToken(read.secrets.idToken) ?? null;
    const { id, secretsProtected: basedOn } = profile;
    await mutate(stellaAppDir, () => {
      const file = readFile(stellaAppDir);
      const current = file.profiles.find((entry) => entry.id === id);
      if (!current || current.secretsProtected !== basedOn || current.planType !== undefined) return;
      current.planType = planType;
      writeFile(stellaAppDir, file);
    }).catch(() => undefined);
    if (planType) return planType;
  }
  const fresh = profile.modelsTierAt !== undefined && Date.now() - profile.modelsTierAt < MODELS_TIER_FRESH_MS;
  if (!fresh) {
    const reading = readModelsTier(stellaAppDir, profile);
    if (profile.modelsTier === undefined) return await reading;
  }
  return profile.modelsTier;
};

export const chatGptSignInState = (stellaAppDir: string): "signed_in" | "ended" | "none" => {
  try {
    const read = readPrivateJsonFileSync(filePath(stellaAppDir));
    const file = (read.kind === "ok" ? read.value : read.kind === "damaged" ? read.recovered : undefined) as
      | Partial<ProfilesFile>
      | undefined;
    const profiles = Array.isArray(file?.profiles) ? file.profiles : [];
    if (profiles.some(isServable)) return "signed_in";
    return profiles.some((profile) => profile.status === "reauth_required" && profile.planUsage !== false)
      ? "ended"
      : "none";
  } catch {
    return "none";
  }
};