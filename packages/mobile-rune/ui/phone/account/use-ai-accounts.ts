import { useEffect, useRef, useState } from "react";
import type { ClaudePlaceStatus, EngineConnection, EngineSettings } from "@stella/contracts/backend/engines";
import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { backendClient } from "@/platform/backend/backend-client";
import { useServerFeature } from "@/platform/backend/server-discovery";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useT } from "@/shared/i18n";
import { phoneAlert, phoneSheet, type PhoneMenuItem } from "../ask";
import { computersReachableFrom, usePhoneDestination, type PhoneDestination } from "../chat-settings/destination";
import { useModelSettings } from "../chat-settings/use-model-settings";
import { openMenu, tapLight } from "../kit";
import { openChatGptUsage, useEngineConnect } from "./engine-connect";

// The phone's side of the desktop's global/ai-accounts: Stella and every Claude, ChatGPT and Gemini
// account in one list, the one the next send runs on marked, and what each row's press and ⋯ do.

const K = "settings.engineAccounts";
const C = `${K}.claude`;
const M = "mobile.engineAccounts";

export type AiPlan = "claude" | "chatgpt" | "gemini";
export const PLAN_NAME_KEYS: Record<AiPlan, string> = { claude: `${K}.claudeTitle`, chatgpt: `${K}.chatgptTitle`, gemini: `${K}.antigravityTitle` };

export type AiAccount = {
  key: string;
  plan: AiPlan;
  name: string;
  email?: string;
  inUse: boolean;
  /** Set when the account can't work where Stella works until someone signs in there. */
  signIn?: () => void;
  /** Where the account works, when that isn't where Stella works now. */
  note?: string;
  /** The account whose "Manage usage" link is on its row. */
  manageUsage?: boolean;
  use: () => void;
  menu: (PhoneMenuItem & { run: () => void })[];
};

const sameEmail = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

const byName = (a: AiAccount, b: AiAccount) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key);

/** How long a pressed row stays marked when the server's answer doesn't confirm it. */
const SWITCH_WAIT_MS = 4000;

type SignInPlace = { key: string; name: string; deviceId?: string; canSignIn: boolean };

/** Where a Claude account can be signed in: the cloud, then the account's computers. */
function claudePlaces(settings: EngineSettings | undefined, devices: readonly DeviceDestination[], cloudName: string, unnamed: string): SignInPlace[] {
  const places: SignInPlace[] = [{ key: "cloud", name: cloudName, canSignIn: true }];
  const add = (deviceId: string, status?: ClaudePlaceStatus) => {
    if (places.some((place) => place.deviceId === deviceId)) return;
    const device = devices.find((entry) => entry.deviceId === deviceId);
    places.push({
      key: `device:${deviceId}`,
      name: device?.label?.trim().replace(/\.local$/iu, "") || status?.deviceName || unnamed,
      deviceId,
      canSignIn: Boolean(device?.online) && status?.cliInstalled !== false,
    });
  };
  for (const place of settings?.claude?.places ?? []) if (place.kind === "device" && place.deviceId) add(place.deviceId, place);
  for (const device of devices) add(device.deviceId);
  return places;
}

const targetDevice = (destination: PhoneDestination): string | undefined =>
  destination.kind === "account" && destination.target.mode === "device" ? destination.target.deviceId : undefined;

const worksInCloud = (destination: PhoneDestination) => destination.kind === "account" && destination.target.mode === "cloud";

export function useAiAccounts() {
  const t = useT();
  const { hasConnectedAccount, cacheScope, identityRevision } = useAuthSessionState();
  const managedModels = useServerFeature("managedModels");
  const destination = usePhoneDestination();
  // A paired computer's chat runs on that computer's own choice of AI: nothing here is in use then, or switches it.
  const switchable = hasConnectedAccount && destination.kind === "account";
  const settings = useModelSettings(switchable ? `${cacheScope}:${identityRevision ?? 0}` : null, destination);
  const engines = useCloudEngines(hasConnectedAccount);
  const deviceList = useBackendValue("devices.list", hasConnectedAccount ? {} : "skip")?.devices;
  const devices = deviceList ?? [];
  const claude = useEngineConnect("anthropic");
  const chatgpt = useEngineConnect("chatgpt");
  const [switching, setSwitching] = useState<string | null>(null);
  const brain = switchable && settings.execution ? settings.brainId : null;
  const { run } = claude;

  const latest = useRef(settings);
  latest.current = settings;

  const pick = (key: string, select: () => void, choose?: () => Promise<unknown>) => () => {
    if (!switchable || switching) return;
    tapLight();
    setSwitching(key);
    void run(async () => {
      await choose?.();
      select();
    }, key).then((done) => {
      if (!done) setSwitching(null);
    });
  };

  const confirm = async (title: string, message: string | undefined, label: string, key: string, action: () => Promise<unknown>) => {
    const picked = await phoneSheet({ title, ...(message ? { message } : {}), actions: [{ id: "go", label }], destructive: "go", cancel: t("mobile.common.cancel"), alert: true });
    if (picked === "go") void run(action, key);
  };

  // ── Claude ──

  const places = claudePlaces(engines, devices, t(`${C}.cloud`), t(`${C}.otherComputer`));
  const here = targetDevice(destination);
  const chosenId = engines?.claude?.chosenAccountId ?? null;
  const chooseClaude = (accountId: string | null) => () => backendClient.call("engines.chooseClaudeAccount", accountId ? { accountId } : {});

  const claudeAccount = (row: EngineConnection): AiAccount => {
    const key = `claude:${row.accountId}`;
    const name = row.email ?? row.label;
    const signedInAt = row.places ?? [];
    const cloud = signedInAt.find((place) => place.kind === "cloud");
    const inCloud = Boolean(cloud && !cloud.loginEnded);
    const ready = worksInCloud(destination) ? inCloud : here ? signedInAt.some((place) => place.kind === "device" && place.deviceId === here) : inCloud || signedInAt.some((place) => place.kind === "device");
    const target = places.find((place) => place.deviceId === here);
    const used = engines?.claude?.places.find((place) => (here ? place.deviceId === here : place.kind === "cloud"))?.inUse ?? engines?.claude?.places.find((place) => place.inUse)?.inUse;
    const choose = engines?.claude && row.accountId !== chosenId ? chooseClaude(row.accountId) : undefined;
    const signIn = (deviceId?: string) => () =>
      claude.start({ ...(row.email ? { email: row.email } : {}), ...(deviceId ? { deviceId } : {}) }, { done: () => void run(async () => {
        await choose?.();
        latest.current.selectEngine("anthropic");
      }) });
    const menu: AiAccount["menu"] = [];
    if (row.accountId === chosenId && engines?.claude?.places.some((place) => place.ownLogin && place.ownLogin.accountId !== chosenId)) {
      menu.push({ id: "own-login", label: t(`${C}.ownLogin`), icon: "desktopcomputer", run: () => void run(chooseClaude(null), key) });
    }
    if (cloud) {
      menu.push({
        id: "out-cloud",
        label: t(`${M}.signOutCloud`),
        icon: "icloud.slash",
        run: () => void confirm(t(`${M}.signOutCloudTitle`, { name }), t(`${M}.signOutCloudBody`), t(`${M}.signOutCloud`), key, () => backendClient.call("engines.signOutClaudeCloud", { accountId: row.accountId })),
      });
    } else {
      menu.push({ id: "in-cloud", label: t(`${M}.signInCloud`), icon: "icloud", run: signIn() });
    }
    menu.push({
      id: "remove",
      label: t(`${M}.remove`),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
      run: () => void confirm(t(`${M}.removeTitle`, { name }), t(`${M}.removeClaudeBody`), t(`${M}.remove`), key, () => backendClient.call("engines.disconnect", { provider: "anthropic", accountId: row.accountId })),
    });
    return {
      key,
      plan: "claude",
      name,
      ...(row.email ? { email: row.email } : {}),
      inUse: brain === "anthropic" && (chosenId ? row.accountId === chosenId : used ? used.accountId === row.accountId || sameEmail(used.email, row.email) : false),
      ...(!ready && target?.canSignIn !== false ? { signIn: signIn(here) } : {}),
      use: pick(key, () => latest.current.selectEngine("anthropic"), choose),
      menu,
    };
  };

  // ── ChatGPT ──

  const chatGptAccounts = (): AiAccount[] => {
    const rows = (engines?.connections ?? []).filter((row) => row.provider === "chatgpt");
    const usable = rows.filter(isEngineConnectionUsable);
    const linked = usable.find((row) => row.active) ?? usable[0];
    const signedIn = rows.map((row): AiAccount => {
      const key = `chatgpt:${row.accountId}`;
      const name = row.email ?? row.name ?? row.label;
      const ready = isEngineConnectionUsable(row);
      const choose = row.active ? undefined : () => backendClient.call("engines.setActiveAccount", { provider: "chatgpt", accountId: row.accountId });
      const menu: AiAccount["menu"] = [];
      if (ready && row !== linked) menu.push({ id: "usage", label: t(`${M}.manageUsage`), icon: "arrow.up.right", run: openChatGptUsage });
      if (!row.status) {
        menu.push({
          id: "out",
          label: t(`${M}.signOut`),
          icon: "rectangle.portrait.and.arrow.right",
          run: () => void confirm(t(`${M}.signOutTitle`, { name }), t(`${M}.signOutBody`), t(`${M}.signOut`), key, async () => {
            const result = await backendClient.call("engines.disconnect", { provider: "chatgpt", accountId: row.accountId });
            if (result && !result.revoked) void phoneAlert(t(`${M}.statusSignedOut`), t(`${M}.revokeUnconfirmed`), t("common.gotIt"));
          }),
        });
      }
      menu.push({
        id: "remove",
        label: t(`${M}.remove`),
        icon: "trash",
        destructive: true,
        separatorBefore: menu.length > 0,
        run: () => void confirm(t(`${M}.removeTitle`, { name }), t(`${M}.removeBody`), t(`${M}.remove`), key, () => backendClient.call("engines.disconnect", { provider: "chatgpt", accountId: row.accountId, forget: true })),
      });
      return {
        key,
        plan: "chatgpt",
        name,
        ...(row.email ? { email: row.email } : {}),
        inUse: brain === "chatgpt" && ready && row.active,
        manageUsage: row === linked,
        ...(ready
          ? {}
          : { signIn: () => chatgpt.start({ accountId: row.accountId, ...(row.status ? {} : { enablePlanUsage: true }) }, { done: () => void run(async () => {
              await choose?.();
              latest.current.selectEngine("chatgpt");
            }) }) }),
        use: pick(key, () => latest.current.selectEngine("chatgpt"), choose),
        menu,
      };
    });
    const known = new Set(rows.map((row) => row.clientId));
    const shared = (engines?.chatGptRegistrations ?? [])
      .filter((registration) => !known.has(registration.clientId) && (registration.email ?? registration.name) && !rows.some((row) => sameEmail(row.email, registration.email)))
      .map((registration): AiAccount => {
        const signIn = () => chatgpt.start({ clientId: registration.clientId }, { done: () => latest.current.selectEngine("chatgpt") });
        return { key: `chatgpt-shared:${registration.clientId}`, plan: "chatgpt", name: (registration.email ?? registration.name)!, inUse: false, signIn, use: signIn, menu: [] };
      });
    return [...signedIn, ...shared].sort(byName);
  };

  // ── Gemini ── (runs on a computer's own Google sign-in)

  const withGemini = devices.filter((device) => device.availability?.capabilities.includes("antigravity"));
  const geminiReady = computersReachableFrom(destination, withGemini).length > 0;
  const geminiNote = () => void phoneAlert(t(PLAN_NAME_KEYS.gemini), t(`${M}.geminiNote`), t("common.gotIt"));
  const geminiAccounts = (): AiAccount[] =>
    withGemini.length === 0
      ? []
      : [
          {
            key: "gemini",
            plan: "gemini",
            name: t(PLAN_NAME_KEYS.gemini),
            inUse: brain === "provider:antigravity",
            ...(geminiReady || !switchable ? {} : { note: t(`${C}.usedOn`, { places: withGemini.map((device) => device.label?.trim().replace(/\.local$/iu, "") || t(`${C}.otherComputer`)).join(", ") }) }),
            use: geminiReady ? pick("gemini", () => latest.current.selectProviderModel("antigravity", latest.current.computerDefaultModel)) : geminiNote,
            menu: [],
          },
        ];

  const listed = [...(engines?.connections ?? []).filter((row) => row.provider === "anthropic").map(claudeAccount).sort(byName), ...chatGptAccounts(), ...geminiAccounts()];
  const stellaInUse = brain === "stella";

  // The pressed row stays marked until the server's own answer says the same.
  const settled = switching !== null && (switching === "stella" ? stellaInUse : Boolean(listed.find((account) => account.key === switching)?.inUse));
  useEffect(() => {
    if (switching === null) return;
    const timer = setTimeout(() => setSwitching(null), settled ? 0 : SWITCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [switching, settled]);

  const addClaude = (anchor: string) => {
    const targets = places.filter((place) => place.canSignIn);
    const signInAt = (place: SignInPlace) => claude.start(place.deviceId ? { deviceId: place.deviceId } : {});
    if (targets.length === 1) return signInAt(targets[0]!);
    void openMenu(
      anchor,
      targets.map((place) => ({
        id: place.key,
        label: place.deviceId ? t(`${C}.addOn`, { place: place.name }) : t(`${K}.addInCloud`),
        icon: place.deviceId ? "desktopcomputer" : "icloud",
        run: () => signInAt(place),
      })),
      t("mobile.common.cancel"),
    );
  };

  const connecting = claude.attempt ? ("claude" as const) : chatgpt.attempt ? ("chatgpt" as const) : null;
  return {
    engines,
    /** False until the account's list has come, so rows never jump in one by one. */
    loaded: engines !== undefined && deviceList !== undefined,
    accounts: switching ? listed.map((account) => ({ ...account, inUse: account.key === switching })) : listed,
    stella: {
      shown: managedModels,
      inUse: switching ? switching === "stella" : stellaInUse,
      use: pick("stella", () => latest.current.selectEngine("stella")),
    },
    busy: claude.busy || chatgpt.busy,
    pending: claude.pending,
    add: {
      claude: addClaude,
      chatgpt: () => chatgpt.start(),
      gemini: withGemini.length > 0 ? undefined : geminiNote,
    },
    connecting,
    connect: connecting === "claude" ? claude : chatgpt,
    connectPlace: claude.attempt?.deviceId ? (places.find((place) => place.deviceId === claude.attempt?.deviceId)?.name ?? t(`${C}.otherComputer`)) : null,
  };
}

export type AiAccounts = ReturnType<typeof useAiAccounts>;