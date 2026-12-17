import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  isEngineConnectionUsable,
  type ChatGptSharedRegistration,
  type ClaudePlaceStatus,
  type EngineConnection,
  type EngineProvider,
  type EngineSettings,
} from "@stella/contracts/backend/engines";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { CHATGPT_SIWC } from "@stella/contracts/chatgpt-siwc";
import { useT } from "@/shared/i18n";
import { backendClient } from "@/platform/backend/backend-client";
import { readAccountPromptAnswer, writeAccountPromptAnswer } from "@/platform/account-prompts/account-prompts";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { chatGptCodeRefused, chatGptRetryForCallback, isChatGptCallback } from "@/features/cloud/chatgpt-connect-retry";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { phoneAlert, phoneMenu, phoneSheet, usePhoneMenuSource, type PhoneMenuItem } from "../ask";
import { glyph } from "../icons";
import { Button, Dot, Hairline, PRESS, rt, SectionLabel, useRn } from "../kit";
import { Dimmed, errorText, LineField, Note, notifySuccess, PrimaryButton, Spinner, tapLight } from "../kit";
import { radius } from "../../../../desktop-rune/ui/theme";

// packages/mobile's EngineAccountsSettings + ClaudeAccountsPanel (the Account drawer's "AI plans"
// page, and the Claude/ChatGPT block on a chat-settings brain page): add a Claude or ChatGPT
// account, in the cloud or on a computer, choose the one in use, sign it out, remove it. Gemini
// signs in only on a computer, so its block shows which computers are signed in.

const C = "settings.engineAccounts.claude";
const M = "mobile.engineAccounts";


const LOOK = {
  account: rt(17, 600, -0.3),
  detail: rt(14, 500, 0, 19),
  place: rt(17, 600, -0.2),
  placeAccount: rt(14, 500),
  add: rt(17, 600, -0.2),
  pill: rt(14, 600),
  initials: rt(14, 700, -0.2),
} as const;

const sameEmail = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

export const accountInitials = (row: Pick<EngineConnection, "email" | "label">): string => {
  const source = (row.email ?? row.label).split("@")[0] ?? "";
  const words = source.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const letters = words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : source.slice(0, 2);
  return letters.toUpperCase() || "?";
};

const planName = (plan: string | undefined) => (plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)}` : undefined);

const openChatGptUsage = () => openExternalUrl(CHATGPT_SIWC.manageUsageUrl);

const safeId = (value: string) => value.replace(/[^A-Za-z0-9_-]/gu, "_");

const onceKey = (key: string): boolean => {
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, "1");
  } catch {}
  return true;
};

// ── Signing in ────────────────────────────────────────────────────────────────────────────────

export type EngineConnectOptions = { accountId?: string; enablePlanUsage?: boolean; clientId?: string; email?: string; deviceId?: string };

type Attempt = { id: string; url: string; deviceId: string | null; options: EngineConnectOptions };

/**
 * packages/mobile's useEngineConnect: the provider's sign-in page opens in the in-app browser
 * (Claude in the cloud or on one of the account's computers, ChatGPT in the cloud), and the code
 * it shows (Claude) or the address it lands on (ChatGPT) is pasted back here.
 */
function useEngineConnect(provider: EngineProvider) {
  const t = useT();
  const { user } = useAuthSessionState();
  const selfHosted = useSelfHostedServer();
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  // The account a row action is working on, so its row shows the wait where it was asked.
  const [pending, setPending] = useState<string | null>(null);
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;
  // Every start, finish and cancel takes a new generation; an answer that comes back for an older
  // one (the page left, Cancel, Start again) is dropped, and a sign-in it opened is abandoned.
  const gen = useRef(0);
  const mounted = useRef(true);
  const live = (mine: number) => mounted.current && gen.current === mine;

  const fail = (error: unknown) => void phoneAlert(t(`${M}.errorTitle`), errorText(error, t(`${M}.errorBody`)), t("common.gotIt"));

  const run = async (action: () => Promise<unknown>, key?: string): Promise<boolean> => {
    setBusy(true);
    setPending(key ?? null);
    try {
      await action();
      return true;
    } catch (error) {
      if (mounted.current) fail(error);
      return false;
    } finally {
      if (mounted.current) {
        setBusy(false);
        setPending(null);
      }
    }
  };

  const abandon = (current: Pick<Attempt, "id" | "deviceId">) => {
    void (
      provider === "chatgpt"
        ? backendClient.call("engines.cancelConnect", { connectId: current.id })
        : current.deviceId
          ? backendClient.call("engines.cancelClaudeDeviceLogin", { deviceId: current.deviceId, loginId: current.id })
          : backendClient.call("engines.cancelClaudeCloudLogin", { loginId: current.id })
    ).catch(() => undefined);
  };

  const drop = () => {
    attemptRef.current = null;
    setAttempt(null);
    setPasted("");
  };

  const open = (url: string) => void rune().shell.openExternal(url, { inApp: true });

  /** `fallback`: what to start instead when the server refuses `options` (a registration it doesn't know). */
  const start = (options: EngineConnectOptions = {}, fallback?: EngineConnectOptions) => {
    const previous = attemptRef.current;
    if (previous) abandon(previous);
    drop();
    const mine = ++gen.current;
    setBusy(true);
    void (async () => {
      try {
        let next: Attempt;
        if (provider === "chatgpt") {
          const started = await backendClient.call("engines.startConnect", {
            provider: "chatgpt",
            ...(options.accountId ? { accountId: options.accountId } : {}),
            ...(options.clientId ? { clientId: options.clientId } : {}),
            ...(options.enablePlanUsage ? { enablePlanUsage: true } : {}),
          });
          next = { id: started.connectId, url: started.authorizeUrl, deviceId: null, options };
        } else {
          const started = options.deviceId
            ? await backendClient.call("engines.startClaudeDeviceLogin", { deviceId: options.deviceId, ...(options.email ? { email: options.email } : {}) })
            : await backendClient.call("engines.startClaudeCloudLogin", options.email ? { email: options.email } : {});
          next = { id: started.loginId, url: started.authorizeUrl, deviceId: options.deviceId ?? null, options };
        }
        if (!live(mine)) return abandon(next);
        attemptRef.current = next;
        setAttempt(next);
        open(next.url);
      } catch (error) {
        if (live(mine) && fallback) start(fallback);
        else if (live(mine)) fail(error);
      } finally {
        if (live(mine)) setBusy(false);
      }
    })();
  };

  // The notice is the account's: once seen on any device (a computer or this phone), it isn't shown again.
  const announceClaudeSync = async () => {
    if (!user?.id) return;
    const firstHere = onceKey(`stella-phone.claude-sync-notice-seen:${user.id}`);
    const seen = (await readAccountPromptAnswer("claude-sync-notice")) !== null;
    if (!firstHere || seen) {
      if (!seen) void writeAccountPromptAnswer("claude-sync-notice", "seen", { ifUnanswered: true }).catch(() => undefined);
      return;
    }
    void writeAccountPromptAnswer("claude-sync-notice", "seen").catch(() => undefined);
    void phoneAlert(t("settings.engineAccounts.claudeTitle"), t(selfHosted ? `${M}.claudeSyncNoteSelfHosted` : `${M}.claudeSyncNote`), t("common.gotIt"));
  };

  const announcePlanUse = async () => {
    if (!onceKey("stella-phone.chatgpt-plan-welcome-shown")) return;
    const picked = await phoneSheet({
      title: t(`${M}.planWelcomeTitle`),
      message: t(`${M}.planWelcomeBody`),
      actions: [{ id: "usage", label: t(`${M}.manageUsage`) }],
      cancel: t("mobile.common.done"),
      alert: true,
    });
    if (picked === "usage") openChatGptUsage();
  };

  const finish = (input = pasted) => {
    const current = attemptRef.current;
    const value = input.trim();
    if (!current || !value || busy) return;
    const mine = ++gen.current;
    setBusy(true);
    void (async () => {
      try {
        if (provider === "chatgpt") {
          const result = await backendClient.call("engines.finishConnect", { connectId: current.id, pastedInput: value });
          if (!live(mine)) return;
          drop();
          setBusy(false);
          notifySuccess();
          if (result.planUsage) await announcePlanUse();
          else void phoneAlert(t(`${M}.statusPlanUsageOff`), t(`${M}.planUsageOffBody`), t("common.gotIt"));
          return;
        }
        if (current.deviceId) await backendClient.call("engines.finishClaudeDeviceLogin", { deviceId: current.deviceId, loginId: current.id, code: value });
        else await backendClient.call("engines.finishClaudeCloudLogin", { loginId: current.id, code: value });
        if (!live(mine)) return;
        drop();
        setBusy(false);
        notifySuccess();
        void announceClaudeSync();
      } catch (error) {
        if (!live(mine)) return;
        const message = errorText(error, t(`${M}.errorBody`));
        // ChatGPT registered Stella and then refused the code: start again on that registration.
        const registered = provider === "chatgpt" ? await chatGptRetryForCallback(value, error) : null;
        if (!live(mine)) return;
        setBusy(false);
        const picked = await phoneSheet({
          title: t(`${M}.errorTitle`),
          message: provider === "chatgpt" && chatGptCodeRefused(message, error) ? t(`${M}.chatgptNotAccepted`) : message,
          actions: [{ id: "again", label: t(`${M}.startAgain`) }],
          cancel: t("mobile.common.cancel"),
          alert: true,
        });
        if (!live(mine) || attemptRef.current !== current) return;
        // A server before e7bfc1001e that doesn't know the registration (its "Sign in again" account is
        // gone) refuses it: start a new one instead.
        if (picked === "again") start(registered ?? current.options, registered && "clientId" in registered ? current.options : undefined);
        else if (provider !== "chatgpt") {
          // A Claude login takes one code: a wrong one ends the attempt.
          abandon(current);
          drop();
        }
      }
    })();
  };

  const cancel = () => {
    gen.current++;
    const current = attemptRef.current;
    if (current) abandon(current);
    drop();
    if (mounted.current) setBusy(false);
  };

  const paste = async () => {
    const clip = (await rune().clipboard.readText().catch(() => "")).trim();
    if (!clip || !mounted.current) return;
    setPasted(clip);
    // ChatGPT's callback address is all a ChatGPT sign-in needs: connect without another tap.
    if (provider === "chatgpt" && isChatGptCallback(clip)) finish(clip);
  };

  // Leaving the page drops an unfinished sign-in, as packages/mobile does.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gen.current++;
      const current = attemptRef.current;
      if (current) abandon(current);
    };
  }, []);

  return { attempt, pasted, setPasted, busy, pending, run, start, finish, cancel, paste, reopen: () => attempt && open(attempt.url) };
}
type Connect = ReturnType<typeof useEngineConnect>;

/** The step after the sign-in page opened: where it signs in, the pasted code or address, Connect. */
function PasteStep({ provider, connect, placeName }: { provider: EngineProvider; connect: Connect; placeName: string | null }) {
  const t = useT();
  const chatgpt = provider === "chatgpt";
  return (
    <col id={`phone-ai-plans-paste-${provider}`} w="full" gap={14} mt={10} mb={6}>
      <Note>
        {chatgpt
          ? t(`${M}.pasteHintChatgpt`)
          : `${placeName ? t("settings.engineAccounts.claudeLogin.whereDevice", { place: placeName }) : t("settings.engineAccounts.claudeLogin.whereCloud")} ${t(`${M}.pasteHintClaude`)}`}
      </Note>
      <LineField
        id={`phone-ai-plans-code-${provider}`}
        value={connect.pasted}
        onChange={connect.setPasted}
        placeholder={chatgpt ? t(`${M}.pastePlaceholderUrl`) : t(`${M}.pastePlaceholder`)}
        inputMode={chatgpt ? "url" : "text"}
        onSubmit={() => connect.finish()}
        trailing={connect.pasted ? null : <Button size="sm" selfAlign="start" label={t(`${M}.pasteFromClipboard`)} onPress={() => void connect.paste()} />}
      />
      <PrimaryButton id={`phone-ai-plans-connect-${provider}`} label={connect.busy ? t(`${M}.connecting`) : t(`${M}.finish`)} busy={connect.busy} disabled={!connect.pasted.trim()} onPress={() => connect.finish()} />
      <row gap={20} wrap>
        <Button size="sm" selfAlign="start" label={chatgpt ? t(`${M}.openChatgptAgain`) : t(`${M}.openClaudeAgain`)} icon={glyph("arrow-up-right")} onPress={connect.reopen} />
        <Dimmed off={connect.busy}>
          <Button size="sm" selfAlign="start" label={t("mobile.common.cancel")} onPress={connect.cancel} />
        </Dimmed>
      </row>
    </col>
  );
}

// ── Shared rows ───────────────────────────────────────────────────────────────────────────────

/** A quiet ⋯ that opens the row's native menu out of itself. */
function MoreButton({ id, label, items, disabled, cancel, working = false }: { id: string; label: string; items: (PhoneMenuItem & { run: () => void })[]; disabled: boolean; cancel: string; working?: boolean }) {
  const c = useRn();
  const out = usePhoneMenuSource(id);
  if (items.length === 0) return null;
  if (working) {
    return (
      <box w={36} h={36} center shrink={false}>
        <Spinner color={c.textMuted} size={18} />
      </box>
    );
  }
  return (
    <box
      id={id}
      role="button"
      label={label}
      focusable={!disabled}
      hidden={out}
      w={36}
      h={36}
      radius={18}
      center
      shrink={false}
      opacity={disabled ? 0.4 : 1}
      {...PRESS}
      onPress={
        disabled
          ? undefined
          : () => {
              tapLight();
              void phoneMenu(id, items, cancel).then((picked) => items.find((item) => item.id === picked)?.run());
            }
      }
    >
      <Icon icon={glyph("ellipsis")} size={17} color={c.textMuted} />
    </box>
  );
}

function Radio({ on }: { on: boolean }) {
  const c = useRn();
  return (
    <box w={20} h={20} radius={10} border={on ? c.accent : c.textWeaker} borderWidth={1.5} center shrink={false}>
      {on ? <box w={10} h={10} radius={radius.full} fill={c.accent} /> : null}
    </box>
  );
}

/** A row's "+ Add …": accent glyph and label, as packages/mobile's addRow. */
function AddRow({ id, label, disabled, onPress }: { id: string; label: string; disabled: boolean; onPress: () => void }) {
  return (
    <row mt={6}>
      <Button id={id} size="sm" icon={glyph("plus")} label={label} disabled={disabled} onPress={onPress} />
    </row>
  );
}

/** A small hairline pill ("Sign in") at a place's end. */
function PillButton({ id, label, disabled, onPress }: { id: string; label: string; disabled: boolean; onPress: () => void }) {
  return <Button id={id} size="sm" label={label} disabled={disabled} onPress={onPress} />;
}

function PlaceIcon({ cloud }: { cloud: boolean }) {
  const c = useRn();
  return (
    <box w={30} h={30} radius={8} fill={c.pill} center shrink={false}>
      <Icon icon={glyph(cloud ? "cloud" : "desktop")} size={16} color={c.text} />
    </box>
  );
}

// ── Claude ────────────────────────────────────────────────────────────────────────────────────

type PlaceRow = { key: string; kind: "cloud" | "device"; name: string; deviceId?: string; online: boolean; status: ClaudePlaceStatus | null };

function ClaudePanel({ settings, devices }: { settings: EngineSettings | undefined; devices: DeviceDestination[] | undefined }) {
  const t = useT();
  const c = useRn();
  const connect = useEngineConnect("anthropic");
  const { busy, run, start } = connect;
  const connecting = connect.attempt !== null;
  const accounts = (settings?.connections ?? []).filter((row) => row.provider === "anthropic");
  const overview = settings?.claude;
  const chosenId = overview?.chosenAccountId ?? null;
  const chosen = accounts.find((row) => row.accountId === chosenId);
  const list = devices ?? [];

  const choose = (accountId: string | null) => {
    tapLight();
    void run(() => backendClient.call("engines.chooseClaudeAccount", accountId ? { accountId } : {}), accountId ?? "automatic");
  };

  const confirm = async (title: string, message: string, label: string, key: string, action: () => Promise<unknown>) => {
    const picked = await phoneSheet({ title, message, actions: [{ id: "go", label }], destructive: "go", cancel: t("mobile.common.cancel"), alert: true });
    if (picked === "go") void run(action, key);
  };

  const signOutCloud = (row: EngineConnection) =>
    void confirm(t(`${M}.signOutCloudTitle`, { name: row.email ?? row.label }), t(`${M}.signOutCloudBody`), t(`${M}.signOutCloud`), row.accountId, () =>
      backendClient.call("engines.signOutClaudeCloud", { accountId: row.accountId }),
    );

  const remove = (row: EngineConnection) =>
    void confirm(t(`${M}.removeTitle`, { name: row.email ?? row.label }), t(`${M}.removeClaudeBody`), t(`${M}.remove`), row.accountId, () =>
      backendClient.call("engines.disconnect", { provider: "anthropic", accountId: row.accountId }),
    );

  const places: PlaceRow[] = [];
  const cloud = overview?.places.find((place) => place.kind === "cloud") ?? null;
  places.push({ key: "cloud", kind: "cloud", name: t(`${C}.cloud`), online: true, status: cloud });
  const seen = new Set<string>();
  for (const place of overview?.places ?? []) {
    if (place.kind !== "device" || !place.deviceId || seen.has(place.deviceId)) continue;
    seen.add(place.deviceId);
    const device = list.find((entry) => entry.deviceId === place.deviceId);
    places.push({
      key: `device:${place.deviceId}`,
      kind: "device",
      name: device?.label?.trim() || place.deviceName || t(`${C}.otherComputer`),
      deviceId: place.deviceId,
      online: device?.online ?? false,
      status: place,
    });
  }
  for (const device of list) {
    if (seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    places.push({ key: `device:${device.deviceId}`, kind: "device", name: device.label?.trim() || t(`${C}.otherComputer`), deviceId: device.deviceId, online: device.online, status: null });
  }

  const signIn = (place: PlaceRow, email?: string) => start({ ...(email ? { email } : {}), ...(place.kind === "device" && place.deviceId ? { deviceId: place.deviceId } : {}) });
  const canSignIn = (place: PlaceRow) => place.kind === "cloud" || (place.online && place.status?.cliInstalled !== false);
  const addTargets = places.filter(canSignIn);

  const reasonText = (place: PlaceRow): string => {
    const reason = place.status?.inUse?.reason;
    if (reason === "selected") return t(`${C}.reasonSelected`);
    if (reason === "own_login") return t(`${C}.reasonOwnLogin`);
    return place.kind === "cloud" ? t(`${C}.reasonCloudLogin`) : t(`${C}.reasonOtherLogin`);
  };

  const accountMenu = (row: EngineConnection) => {
    const inCloud = (row.places ?? []).some((place) => place.kind === "cloud");
    return [
      inCloud
        ? { id: "out-cloud", label: t(`${M}.signOutCloud`), icon: "icloud.slash", run: () => signOutCloud(row) }
        : { id: "in-cloud", label: t(`${M}.signInCloud`), icon: "icloud", run: () => start(row.email ? { email: row.email } : {}) },
      { id: "remove", label: t(`${M}.remove`), icon: "trash", destructive: true, separatorBefore: true, run: () => remove(row) },
    ];
  };

  const choice = (key: string, label: string, detail: string | undefined, selected: boolean, onPress: () => void, menu?: (PhoneMenuItem & { run: () => void })[]) => (
    <row key={key} id={`phone-ai-plans-claude-${safeId(key)}`} role="radio" label={label} selected={selected} focusable={!busy} w="full" minH={48} py={8} align="center" gap={12} pressScale={0.985} onPress={selected || busy ? undefined : onPress}>
      <Radio on={selected} />
      <col grow={1} minW={0} gap={2}>
        <text {...LOOK.account} color={c.text} nowrap truncate="middle">
          {label}
        </text>
        {detail ? (
          <text {...LOOK.detail} color={c.textMuted} maxLines={2}>
            {detail}
          </text>
        ) : null}
      </col>
      {menu ? <MoreButton id={`phone-ai-plans-claude-more-${safeId(key)}`} label={t(`${M}.moreLabel`, { name: label })} items={menu} disabled={busy} working={connect.pending === key} cancel={t("mobile.common.cancel")} /> : null}
    </row>
  );

  const addId = "phone-ai-plans-add-claude";
  const openAdd = () => {
    tapLight();
    if (addTargets.length === 1) return signIn(addTargets[0]!);
    const items = addTargets.map((place) => ({
      id: place.key,
      label: place.kind === "cloud" ? t("settings.engineAccounts.addInCloud") : t(`${C}.addOn`, { place: place.name }),
      icon: place.kind === "cloud" ? "icloud" : "desktopcomputer",
    }));
    void phoneMenu(addId, items, t("mobile.common.cancel")).then((picked) => {
      const place = addTargets.find((entry) => entry.key === picked);
      if (place) signIn(place);
    });
  };

  const targetName = connect.attempt?.deviceId ? (places.find((place) => place.deviceId === connect.attempt?.deviceId)?.name ?? t(`${C}.otherComputer`)) : null;

  return (
    <col w="full" id="phone-ai-plans-claude">
      <col w="full" role="radiogroup">
        {overview ? choice("automatic", t(`${C}.automatic`), t(`${C}.automaticHint`), chosenId === null, () => choose(null)) : null}
        {accounts.map((row) => choice(row.accountId, row.email ?? row.label, planName(row.plan), row.accountId === chosenId, () => choose(row.accountId), accountMenu(row)))}
      </col>
      {accounts.length > 0 ? (
        <box mt={4}>
          <Note>{t(`${C}.chooseNote`)}</Note>
        </box>
      ) : null}

      <box h={22} />
      <SectionLabel>{t(`${C}.inUseTitle`)}</SectionLabel>
      {places.map((place) => {
        const status = place.status;
        const inUse = status?.inUse ?? null;
        const missingChosen = status ? status.missingChosen : Boolean(chosen);
        const notInstalled = status?.cliInstalled === false;
        const statusText = !place.online
          ? t(`${C}.offline`)
          : notInstalled
            ? t(`${C}.cliMissing`)
            : !status && place.kind === "device"
              ? t(`${C}.unknown`)
              : !inUse
                ? t(`${C}.notSignedIn`)
                : null;
        const ownEmail = place.kind === "device" && status?.ownLogin?.email && !sameEmail(status.ownLogin.email, inUse?.email) ? status.ownLogin.email : null;
        const needsSignIn = canSignIn(place) && (missingChosen || (!inUse && (status !== null || place.kind === "cloud")));
        return (
          <row key={place.key} id={`phone-ai-plans-claude-place-${place.kind === "cloud" ? "cloud" : safeId(place.deviceId ?? "")}`} w="full" py={10} align="start" gap={12}>
            <PlaceIcon cloud={place.kind === "cloud"} />
            <col grow={1} minW={0} gap={2}>
              <text {...LOOK.place} color={c.text} maxLines={1}>
                {place.name}
              </text>
              {inUse ? (
                <>
                  {inUse.email ? (
                    <text {...LOOK.placeAccount} color={c.text} nowrap truncate="middle">
                      {inUse.email}
                    </text>
                  ) : null}
                  <text {...LOOK.detail} color={inUse.reason === "selected" ? c.accent : c.textMuted}>
                    {reasonText(place)}
                  </text>
                </>
              ) : null}
              {statusText ? (
                <text {...LOOK.detail} color={c.textMuted}>
                  {statusText}
                </text>
              ) : null}
              {ownEmail ? (
                <text {...LOOK.detail} color={c.textMuted}>
                  {t(`${C}.ownLoginNote`, { email: ownEmail })}
                </text>
              ) : null}
              {missingChosen && chosen?.email && place.online && !notInstalled ? (
                <text {...LOOK.detail} color={c.danger}>
                  {t(inUse ? `${C}.missingChosenFallback` : `${C}.missingChosen`, { email: chosen.email })}
                </text>
              ) : null}
            </col>
            {needsSignIn ? (
              <PillButton
                id={`phone-ai-plans-claude-sign-in-${place.kind === "cloud" ? "cloud" : safeId(place.deviceId ?? "")}`}
                label={t("settings.engineAccounts.signIn")}
                disabled={busy || connecting}
                onPress={() => {
                  tapLight();
                  signIn(place, missingChosen ? chosen?.email : undefined);
                }}
              />
            ) : null}
          </row>
        );
      })}

      {connect.attempt ? <PasteStep provider="anthropic" connect={connect} placeName={targetName} /> : <AddRow id={addId} label={t(`${M}.connectClaude`)} disabled={busy || addTargets.length === 0} onPress={openAdd} />}
    </col>
  );
}

// ── ChatGPT ───────────────────────────────────────────────────────────────────────────────────

type ReusableRegistration = ChatGptSharedRegistration & { who?: string };

const reusableRegistrations = (settings: EngineSettings | undefined): ReusableRegistration[] => {
  const known = new Set((settings?.connections ?? []).flatMap((row) => (row.provider === "chatgpt" && row.clientId ? [row.clientId] : [])));
  const result: ReusableRegistration[] = [];
  for (const registration of settings?.chatGptRegistrations ?? []) {
    if (known.has(registration.clientId)) continue;
    known.add(registration.clientId);
    result.push({ ...registration, who: registration.email ?? registration.name });
  }
  return result;
};

function Monogram({ text, children }: { text?: string; children?: ReactNode }) {
  const c = useRn();
  return (
    <box w={38} h={38} radius={radius.full} fill={c.surfaceInset} center shrink={false}>
      {text ? (
        <text {...LOOK.initials} color={c.text} maxLines={1}>
          {text}
        </text>
      ) : (
        children
      )}
    </box>
  );
}

function ChatGptPanel({ settings }: { settings: EngineSettings | undefined }) {
  const t = useT();
  const c = useRn();
  const connect = useEngineConnect("chatgpt");
  const { busy, run, start } = connect;
  const connecting = connect.attempt !== null;
  const accounts = (settings?.connections ?? []).filter((row) => row.provider === "chatgpt");
  const registrations = reusableRegistrations(settings);

  const confirm = async (title: string, message: string, label: string, key: string, action: () => Promise<unknown>) => {
    const picked = await phoneSheet({ title, message, actions: [{ id: "go", label }], destructive: "go", cancel: t("mobile.common.cancel"), alert: true });
    if (picked === "go") void run(action, key);
  };

  const switchTo = (row: EngineConnection) => {
    tapLight();
    void run(() => backendClient.call("engines.setActiveAccount", { provider: "chatgpt", accountId: row.accountId }), row.accountId);
  };
  const canUse = (row: EngineConnection) => !row.active && isEngineConnectionUsable(row);

  const signOut = (row: EngineConnection) =>
    void confirm(t(`${M}.signOutTitle`, { name: row.email ?? row.label }), t(`${M}.signOutBody`), t(`${M}.signOut`), row.accountId, async () => {
      const result = await backendClient.call("engines.disconnect", { provider: "chatgpt", accountId: row.accountId });
      if (result && !result.revoked) void phoneAlert(t(`${M}.statusSignedOut`), t(`${M}.revokeUnconfirmed`), t("common.gotIt"));
    });

  const remove = (row: EngineConnection) =>
    void confirm(t(`${M}.removeTitle`, { name: row.email ?? row.label }), t(`${M}.removeBody`), t(`${M}.remove`), row.accountId, () =>
      backendClient.call("engines.disconnect", { provider: "chatgpt", accountId: row.accountId, forget: true }),
    );

  const menu = (row: EngineConnection) => {
    const items: (PhoneMenuItem & { run: () => void })[] = [];
    if (canUse(row)) items.push({ id: "use", label: t(`${M}.useAccount`), icon: "checkmark.circle", run: () => switchTo(row) });
    if (row.status) items.push({ id: "again", label: t(`${M}.signInAgain`), icon: "arrow.clockwise", run: () => start({ accountId: row.accountId }) });
    if (!row.status && row.planUsage === false) items.push({ id: "plan", label: t(`${M}.enablePlanUsage`), icon: "checkmark.shield", run: () => start({ accountId: row.accountId, enablePlanUsage: true }) });
    if (!row.status) items.push({ id: "out", label: t(`${M}.signOut`), icon: "rectangle.portrait.and.arrow.right", destructive: true, separatorBefore: items.length > 0, run: () => signOut(row) });
    items.push({ id: "remove", label: t(`${M}.remove`), icon: "trash", destructive: true, separatorBefore: row.status !== undefined && items.length > 0, run: () => remove(row) });
    return items;
  };

  const subtitle = (row: EngineConnection): string | undefined => {
    if (row.status === "signed_out") return t(`${M}.statusSignedOut`);
    if (row.status === "reauth_required") return t(`${M}.statusReauth`);
    if (row.planUsage === false) return t(`${M}.statusPlanUsageOff`);
    return planName(row.plan);
  };

  return (
    <col w="full" id="phone-ai-plans-chatgpt">
      {accounts.map((row) => {
        const name = row.email ?? row.name ?? row.label;
        const sub = subtitle(row);
        const warn = !isEngineConnectionUsable(row);
        return (
          <row
            key={row.accountId}
            id={`phone-ai-plans-chatgpt-${safeId(row.accountId)}`}
            role="button"
            label={row.active ? `${name}, ${t(`${M}.active`)}` : name}
            selected={row.active}
            focusable={!busy}
            w="full"
            minH={54}
            py={7}
            align="center"
            gap={12}
            pressScale={0.985}
            onPress={busy || !canUse(row) ? undefined : () => switchTo(row)}
          >
            <Monogram text={accountInitials(row)} />
            <col grow={1} minW={0} gap={2}>
              <row align="center" gap={8}>
                <text {...LOOK.account} color={c.text} nowrap truncate="middle" shrink>
                  {name}
                </text>
                {row.active ? <Dot size={6} /> : null}
              </row>
              {sub ? (
                <text {...LOOK.detail} color={warn ? c.danger : c.textMuted} maxLines={2}>
                  {sub}
                </text>
              ) : null}
            </col>
            <MoreButton id={`phone-ai-plans-chatgpt-more-${safeId(row.accountId)}`} label={t(`${M}.moreLabel`, { name })} items={menu(row)} disabled={busy} working={connect.pending === row.accountId} cancel={t("mobile.common.cancel")} />
          </row>
        );
      })}
      {registrations.map((registration) => (
        <row
          key={registration.clientId}
          id={`phone-ai-plans-chatgpt-continue-${safeId(registration.clientId)}`}
          role="button"
          label={registration.who ? t(`${M}.continueAsChatgpt`, { name: registration.who }) : t(`${M}.continueWithChatgpt`)}
          focusable={!busy && !connecting}
          w="full"
          minH={54}
          py={7}
          align="center"
          gap={12}
          opacity={busy || connecting ? 0.45 : 1}
          pressScale={0.985}
          onPress={busy || connecting ? undefined : () => start({ clientId: registration.clientId })}
        >
          <Monogram text={registration.who ? accountInitials({ email: registration.email, label: registration.who }) : undefined}>
            <Icon icon={glyph("chat")} size={16} color={c.text} />
          </Monogram>
          <text {...LOOK.account} color={c.text} grow={1} maxLines={1}>
            {registration.who ? t(`${M}.continueAsChatgpt`, { name: registration.who }) : t(`${M}.continueWithChatgpt`)}
          </text>
        </row>
      ))}

      {connect.attempt ? (
        <PasteStep provider="chatgpt" connect={connect} placeName={null} />
      ) : (
        <AddRow
          id="phone-ai-plans-add-chatgpt"
          label={t(`${M}.connectChatgpt`)}
          disabled={busy}
          onPress={() => {
            tapLight();
            start();
          }}
        />
      )}
      {accounts.length > 0 ? <Button size="sm" selfAlign="start" label={t(`${M}.manageUsage`)} icon={glyph("arrow-up-right")} onPress={openChatGptUsage} /> : null}
    </col>
  );
}

// ── Gemini ────────────────────────────────────────────────────────────────────────────────────

/** Gemini runs on a computer's own Google sign-in, so the phone shows where it's signed in. */
function GeminiPanel({ devices }: { devices: DeviceDestination[] | undefined }) {
  const t = useT();
  const c = useRn();
  const list = devices ?? [];
  return (
    <col w="full" id="phone-ai-plans-gemini">
      {list.map((device) => {
        const signedIn = Boolean(device.availability?.capabilities.includes("antigravity"));
        const status = !device.online ? t(`${C}.offline`) : signedIn ? t(`${M}.signedIn`) : t(`${C}.notSignedIn`);
        return (
          <row key={device.deviceId} id={`phone-ai-plans-gemini-${safeId(device.deviceId)}`} w="full" py={10} align="center" gap={12}>
            <PlaceIcon cloud={false} />
            <col grow={1} minW={0} gap={2}>
              <text {...LOOK.place} color={c.text} maxLines={1}>
                {device.label?.trim() || t(`${C}.otherComputer`)}
              </text>
              <text {...LOOK.detail} color={c.textMuted}>
                {status}
              </text>
            </col>
            {signedIn && device.online ? <Icon icon={glyph("check")} size={16} color={c.accent} /> : null}
          </row>
        );
      })}
      <box mt={list.length > 0 ? 4 : 0}>
        <Note>{t(`${M}.geminiNote`)}</Note>
      </box>
    </col>
  );
}

// ── Summary ───────────────────────────────────────────────────────────────────────────────────

/** The Account drawer row's value: the plans connected now ("Claude, Gemini"), or "Not connected". */
export function useAiPlansSummary(enabled: boolean): string | undefined {
  const t = useT();
  const settings = useCloudEngines(enabled);
  const devices = useBackendValue("devices.list", enabled ? {} : "skip")?.devices;
  if (!enabled || settings === undefined) return undefined;
  const names = [
    // Claude counts wherever it's signed in (the cloud or a computer); the helper only knows the cloud.
    settings.connections.some((row) => row.provider === "anthropic" && (row.places ?? []).length > 0) ? "Claude" : null,
    settings.connections.some((row) => row.provider === "chatgpt" && isEngineConnectionUsable(row)) ? "ChatGPT" : null,
    devices?.some((device) => device.availability?.capabilities.includes("antigravity")) ? "Gemini" : null,
  ].filter(Boolean);
  return names.length > 0 ? names.join(", ") : t("settings.engineAccounts.notConnected");
}

// ── Pages ─────────────────────────────────────────────────────────────────────────────────────

/** The Account drawer's "AI plans" page: Claude, ChatGPT and Gemini. */
export function AiPlansPage() {
  const t = useT();
  const settings = useCloudEngines(true);
  const devices = useBackendValue("devices.list", {})?.devices;
  return (
    <col w="full">
      <SectionLabel>{t(`${M}.claudeSection`)}</SectionLabel>
      <ClaudePanel settings={settings} devices={devices} />
      <Hairline />
      <SectionLabel>{t(`${M}.chatgptSection`)}</SectionLabel>
      <ChatGptPanel settings={settings} />
      <Hairline />
      <SectionLabel>{t("settings.engineAccounts.antigravityTitle")}</SectionLabel>
      <GeminiPanel devices={devices} />
    </col>
  );
}

/** One provider's accounts on a chat-settings brain page (packages/mobile's embedded="panel"). */
export function EngineAccountPanel({ provider }: { provider: EngineProvider }) {
  const settings = useCloudEngines(true);
  const devices = useBackendValue("devices.list", provider === "anthropic" ? {} : "skip")?.devices;
  return provider === "anthropic" ? <ClaudePanel settings={settings} devices={devices} /> : <ChatGptPanel settings={settings} />;
}