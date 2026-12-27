import { useCallback, useMemo, useState } from "react";
import type { EngineConnection } from "@stella/contracts/backend/engines";
import { showToast } from "@/kit";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { cloudEnginesApi, useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useModelDestination, type ModelDestination } from "@/features/execution-placement/use-model-destination";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useT } from "@/shared/i18n";
import { switchAi, useAiInUse } from "./ai-in-use";
import type { AiPlan, AiSignInRequest } from "./ai-sign-in-store";

const K = "settings.engineAccounts";

export type AccountAction = {
  key: string;
  label: string;
  confirm: { title: string; body?: string; confirmLabel: string };
  run: () => Promise<void>;
};

export type AiAccount = {
  key: string;
  plan: AiPlan;
  name: string;
  email?: string;
  inUse: boolean;
  checking?: boolean;
  /** Set when the account can't work where Stella works until someone signs in there. */
  signIn?: AiSignInRequest;
  use: () => Promise<void>;
  actions: AccountAction[];
};

export const PLAN_BRANDS: Record<AiPlan, string> = { claude: "anthropic", chatgpt: "openai", gemini: "gemini" };
export const PLAN_NAME_KEYS: Record<AiPlan, string> = {
  claude: `${K}.claudeTitle`,
  chatgpt: `${K}.chatgptTitle`,
  gemini: `${K}.antigravityTitle`,
};

export const sameEmail = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

const byName = (a: AiAccount, b: AiAccount) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key);

const worksFrom = (destination: ModelDestination, hasLocal: boolean): "here" | "cloud" | "device" =>
  destination.kind === "here" ? (hasLocal ? "here" : "cloud") : destination.kind;

/** Every Claude, ChatGPT and Gemini account this person added, with the one Stella runs on marked. */
export function useAiAccounts() {
  const t = useT();
  const { isAuthenticated } = useAuthState();
  const engines = useCloudEngines(isAuthenticated);
  const claude = useClaudeLocalAccounts();
  const chatgpt = useChatGptProfiles();
  const antigravity = useAntigravity();
  const { destination } = useModelDestination();
  const ai = useAiInUse(engines);
  const [switching, setSwitching] = useState<string | null>(null);

  const use = useCallback(
    (key: string, plan: AiPlan | "stella", choose?: () => Promise<unknown>) => async () => {
      setSwitching(key);
      try {
        await choose?.();
        await switchAi(plan, { gemini: antigravity.status, engines });
      } catch (error) {
        showToast({ title: error instanceof Error && error.message ? error.message : t(`${K}.errorGeneric`), variant: "error" });
      } finally {
        setSwitching(null);
      }
    },
    [antigravity.status, engines, t],
  );

  const confirmRemove = (name: string, body: string) => ({ title: t(`${K}.confirm.removeTitle`, { name }), body, confirmLabel: t(`${K}.remove`) });
  const confirmSignOut = (place: "Computer" | "Cloud", name: string) => ({
    title: t(`${K}.confirm.signOut${place}Title`, { name }),
    body: t(`${K}.confirm.signOut${place}Body`),
    confirmLabel: t(`${K}.signOut`),
  });

  const claudeAccounts = (): AiAccount[] => {
    const place = worksFrom(destination, claude.available);
    const rows = (engines?.connections ?? []).filter((row) => row.provider === "anthropic");
    const chosenId = engines?.claude?.chosenAccountId ?? null;
    const localOf = (email: string | undefined) => claude.configs.find((config) => sameEmail(config.email, email));
    const active = claude.configs.find((config) => config.configId === claude.activeConfigId);
    const cloudPlace = engines?.claude?.places.find((entry) => entry.kind === "cloud");
    const usedEmail = rows.find((row) => row.accountId === chosenId)?.email ?? (place === "cloud" ? cloudPlace?.inUse?.email : active?.email);

    const accountRow = (row: EngineConnection): AiAccount => {
      const config = localOf(row.email);
      const name = row.email ?? row.label;
      const cloud = (row.places ?? []).find((entry) => entry.kind === "cloud");
      const signedIn = place === "here" ? !claude.loaded || Boolean(config?.loggedIn) : place === "cloud" ? Boolean(cloud && !cloud.loginEnded) : true;
      const ownConfig = config && !config.isDefault ? config : undefined;
      const overview = engines?.claude;
      const actions: AccountAction[] = [];
      const outHere = ownConfig?.loggedIn
        ? { key: "out-here", label: t(`${K}.signOutComputer`), confirm: confirmSignOut("Computer", name), run: () => claude.signOut(ownConfig.configId) }
        : undefined;
      const outCloud = cloud
        ? { key: "out-cloud", label: t(`${K}.signOutCloud`), confirm: confirmSignOut("Cloud", name), run: async () => void (await cloudEnginesApi.signOutClaudeCloud(row.accountId)) }
        : undefined;
      // Claude Code's own login here is reported again as soon as it's forgotten, so removing it would bring it straight back.
      const staysHere = claude.configs.some((entry) => entry.isDefault && entry.loggedIn && sameEmail(entry.email, row.email));
      if (staysHere || (outHere && outCloud)) actions.push(...[outHere, outCloud].filter((action) => action !== undefined));
      if (row.accountId === chosenId && overview?.places.some((entry) => entry.ownLogin && entry.ownLogin.accountId !== chosenId)) {
        actions.push({
          key: "own-login",
          label: t(`${K}.claude.ownLogin`),
          confirm: { title: t(`${K}.claude.ownLogin`), body: t(`${K}.claude.automaticHint`), confirmLabel: t(`${K}.use`) },
          run: async () => void (await cloudEnginesApi.chooseClaudeAccount(null)),
        });
      }
      if (!staysHere) actions.push({
        key: "remove",
        label: t(`${K}.remove`),
        confirm: confirmRemove(name, t(`${K}.confirm.${ownConfig ? (cloud ? "removeBodyBoth" : "removeBodyComputer") : cloud ? "removeClaudeBodyCloud" : "removeClaudeBody"}`)),
        run: async () => {
          if (ownConfig) await claude.signOut(ownConfig.configId);
          await cloudEnginesApi.disconnect("anthropic", row.accountId);
        },
      });
      const key = `claude:${row.accountId}`;
      return {
        key,
        plan: "claude",
        name,
        ...(row.email ? { email: row.email } : {}),
        checking: place === "here" && !claude.loaded,
        inUse: ai === "claude" && (chosenId ? row.accountId === chosenId : sameEmail(row.email, usedEmail)),
        ...(signedIn ? {} : { signIn: { plan: "claude" as const, thenUse: true, ...(row.email ? { email: row.email } : {}), ...(place === "here" && config ? { claudeConfigId: config.configId } : {}) } }),
        use: use(key, "claude", engines?.claude && row.accountId !== chosenId ? () => cloudEnginesApi.chooseClaudeAccount(row.accountId) : undefined),
        actions,
      };
    };

    const onlyHere = claude.configs
      .filter((config) => (config.email ? !rows.some((row) => sameEmail(row.email, config.email)) : !config.isDefault || config.loggedIn) && (config.loggedIn || !config.isDefault || config.ended))
      .map((config): AiAccount => {
        const key = `claude-here:${config.configId}`;
        const name = config.email ?? t(config.loggedIn ? PLAN_NAME_KEYS.claude : `${K}.signedOutLogin`);
        return {
          key,
          plan: "claude",
          name,
          ...(config.email ? { email: config.email } : {}),
          inUse: ai === "claude" && !chosenId && place === "here" && config.configId === claude.activeConfigId,
          ...(config.loggedIn ? {} : { signIn: { plan: "claude" as const, claudeConfigId: config.configId, thenUse: true, ...(config.email ? { email: config.email } : {}) } }),
          use: use(key, "claude", config.configId === claude.activeConfigId || isAuthenticated ? undefined : async () => {
            await window.desktop?.system?.chooseClaudeLocalConfig?.(config.configId);
            await claude.reload();
          }),
          actions: config.isDefault
            ? []
            : [{
                key: "remove",
                label: t(`${K}.remove`),
                confirm: config.loggedIn ? confirmRemove(name, t(`${K}.confirm.removeBodyComputer`)) : { title: t(`${K}.confirm.removeSignedOutTitle`), confirmLabel: t(`${K}.remove`) },
                run: () => claude.signOut(config.configId),
              }],
        };
      });
    return [...rows.map(accountRow), ...onlyHere].sort(byName);
  };

  const chatGptAccounts = (): AiAccount[] => {
    if (!chatgpt.available && !isAuthenticated) return [];
    const place = worksFrom(destination, chatgpt.available);
    const cloudRows = isAuthenticated ? (engines?.connections ?? []).filter((row) => row.provider === "chatgpt") : [];
    const profiles = chatgpt.available ? chatgpt.profiles : [];
    const isSame = (a: { clientId?: string; email?: string }, b: { clientId?: string; email?: string }) => Boolean(a.clientId && a.clientId === b.clientId) || sameEmail(a.email, b.email);
    const entries: Array<{ key: string; name: string; email?: string; clientId?: string; cloud?: EngineConnection; local?: (typeof profiles)[number] }> = cloudRows.map((cloud) => {
      const local = profiles.find((profile) => isSame(profile, cloud));
      return { key: `chatgpt:${cloud.accountId}`, name: cloud.email ?? cloud.name ?? cloud.label, email: cloud.email, clientId: cloud.clientId, cloud, ...(local ? { local } : {}) };
    });
    for (const local of profiles) {
      if (entries.some((entry) => entry.local === local)) continue;
      entries.push({ key: `chatgpt-here:${local.id}`, name: local.email ?? local.name ?? local.label, email: local.email, clientId: local.clientId, local });
    }
    for (const registration of engines?.chatGptRegistrations ?? []) {
      const name = registration.email ?? registration.name;
      if (!name || entries.some((entry) => isSame(entry, registration))) continue;
      entries.push({ key: `chatgpt-shared:${registration.clientId}`, name, email: registration.email, clientId: registration.clientId });
    }
    return entries
      .map(({ key, name, email, clientId, cloud, local }): AiAccount => {
        const checking = place === "here" && (!chatgpt.listed || local?.status === "checking");
        const here = local?.status === "signed_in";
        const inCloud = Boolean(cloud && !cloud.status);
        const usableHere = here && local?.planUsage !== false;
        const usableInCloud = inCloud && cloud?.planUsage !== false;
        const signedIn = place === "here" ? usableHere : place === "cloud" ? usableInCloud : true;
        const active = place === "cloud" ? Boolean(cloud?.active) : Boolean(local?.active ?? cloud?.active);
        const actions: AccountAction[] = [];
        const signOutHere = async (id: string) => void (await chatgpt.signOut(id));
        if (local && here && cloud && inCloud) {
          actions.push(
            { key: "out-here", label: t(`${K}.signOutComputer`), confirm: confirmSignOut("Computer", name), run: () => signOutHere(local.id) },
            { key: "out-cloud", label: t(`${K}.signOutCloud`), confirm: confirmSignOut("Cloud", name), run: async () => void (await cloudEnginesApi.disconnect("chatgpt", cloud.accountId)) },
          );
        }
        if (local || cloud) {
          actions.push({
            key: "remove",
            label: t(`${K}.remove`),
            confirm: confirmRemove(name, t(`${K}.confirm.${local && cloud ? "removeBodyBoth" : local ? "removeBodyComputer" : "removeBodyCloud"}`)),
            run: async () => {
              if (local) await chatgpt.remove(local.id);
              if (cloud) await cloudEnginesApi.disconnect("chatgpt", cloud.accountId, { forget: true });
            },
          });
        }
        const signInOptions =
          place === "cloud"
            ? { ...(cloud ? { accountId: cloud.accountId } : clientId ? { clientId } : {}), ...(inCloud ? { enablePlanUsage: true } : {}) }
            : { ...(local ? { profileId: local.id } : clientId ? { sharedClientId: clientId } : {}), ...(here ? { enablePlanUsage: true } : {}) };
        return {
          key,
          plan: "chatgpt",
          name,
          ...(email ? { email } : {}),
          checking,
          inUse: ai === "chatgpt" && signedIn && active,
          ...(signedIn || checking ? {} : { signIn: { plan: "chatgpt" as const, chatGpt: signInOptions, thenUse: true, ...(email ? { email } : {}) } }),
          use: use(key, "chatgpt", async () => {
            if (cloud && usableInCloud && !cloud.active) await cloudEnginesApi.setActiveAccount("chatgpt", cloud.accountId);
            if (local && usableHere && !local.active) await chatgpt.setActive(local.id);
          }),
          actions,
        };
      })
      .sort(byName);
  };

  const geminiAccounts = (): AiAccount[] => {
    const signedInHere = Boolean(antigravity.status?.signedIn);
    const there = destination.kind === "device" && Boolean(destination.signedIn?.includes("antigravity"));
    if (!signedInHere && !there) return [];
    const name = t(PLAN_NAME_KEYS.gemini);
    return [{
      key: "gemini",
      plan: "gemini",
      name,
      inUse: ai === "gemini",
      use: use("gemini", "gemini"),
      actions: signedInHere
        ? [{ key: "out-here", label: t(`${K}.signOutComputer`), confirm: confirmSignOut("Computer", name), run: () => antigravity.signOut() }]
        : [],
    }];
  };

  const listed = [...claudeAccounts(), ...chatGptAccounts(), ...geminiAccounts()];
  const accounts = switching ? listed.map((account) => ({ ...account, inUse: account.key === switching })) : listed;
  const stella = useMemo(() => ({ inUse: switching ? switching === "stella" : ai === "stella", use: use("stella", "stella") }), [ai, switching, use]);
  return { accounts, stella, busy: switching !== null, geminiAvailable: antigravity.available };
}