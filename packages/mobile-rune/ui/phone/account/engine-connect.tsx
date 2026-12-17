import { useEffect, useRef, useState } from "react";
import type { EngineProvider } from "@stella/contracts/backend/engines";
import { CHATGPT_SIWC } from "@stella/contracts/chatgpt-siwc";
import { useT } from "@/shared/i18n";
import { backendClient } from "@/platform/backend/backend-client";
import { readAccountPromptAnswer, writeAccountPromptAnswer } from "@/platform/account-prompts/account-prompts";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { chatGptCodeRefused, chatGptRetryForCallback, isChatGptCallback } from "@/features/cloud/chatgpt-connect-retry";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import { phoneAlert, phoneSheet } from "../ask";
import { glyph } from "../icons";
import { errorText, LineField, Note, notifySuccess, PrimaryButton, RowAction } from "../kit";

// Signing in to a Claude or ChatGPT account from the phone.

const M = "mobile.engineAccounts";

export const openChatGptUsage = () => openExternalUrl(CHATGPT_SIWC.manageUsageUrl);

const onceKey = (key: string): boolean => {
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, "1");
  } catch {}
  return true;
};

// ── Signing in ────────────────────────────────────────────────────────────────────────────────

export type EngineConnectOptions = { accountId?: string; enablePlanUsage?: boolean; clientId?: string; email?: string; deviceId?: string };

type Attempt = { id: string; url: string; deviceId: string | null; options: EngineConnectOptions; done?: () => void };

/**
 * packages/mobile's useEngineConnect: the provider's sign-in page opens in the in-app browser
 * (Claude in the cloud or on one of the account's computers, ChatGPT in the cloud), and the code
 * it shows (Claude) or the address it lands on (ChatGPT) is pasted back here.
 */
export function useEngineConnect(provider: EngineProvider) {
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

  /** `done`: what follows once it's signed in. `fallback`: what to start instead when the server refuses `options` (a registration it doesn't know). */
  const start = (options: EngineConnectOptions = {}, { done, fallback }: { done?: () => void; fallback?: EngineConnectOptions } = {}) => {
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
          next = { id: started.connectId, url: started.authorizeUrl, deviceId: null, options, done };
        } else {
          const started = options.deviceId
            ? await backendClient.call("engines.startClaudeDeviceLogin", { deviceId: options.deviceId, ...(options.email ? { email: options.email } : {}) })
            : await backendClient.call("engines.startClaudeCloudLogin", options.email ? { email: options.email } : {});
          next = { id: started.loginId, url: started.authorizeUrl, deviceId: options.deviceId ?? null, options, done };
        }
        if (!live(mine)) return abandon(next);
        attemptRef.current = next;
        setAttempt(next);
        open(next.url);
      } catch (error) {
        if (live(mine) && fallback) start(fallback, { done });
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
          if (result.planUsage) current.done?.();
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
        current.done?.();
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
        if (picked === "again") start(registered ?? current.options, { done: current.done, ...(registered && "clientId" in registered ? { fallback: current.options } : {}) });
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
export type Connect = ReturnType<typeof useEngineConnect>;

/** The step after the sign-in page opened: where it signs in, the pasted code or address, Connect. */
export function ConnectStep({ plan, connect, placeName }: { plan: "claude" | "chatgpt"; connect: Connect; placeName: string | null }) {
  const t = useT();
  const chatgpt = plan === "chatgpt";
  return (
    <col id={`phone-account-connect-${plan}`} w="full" gap={16}>
      <Note>
        {chatgpt
          ? t(`${M}.pasteHintChatgpt`)
          : `${placeName ? t("settings.engineAccounts.claudeLogin.whereDevice", { place: placeName }) : t("settings.engineAccounts.claudeLogin.whereCloud")} ${t(`${M}.pasteHintClaude`)}`}
      </Note>
      <LineField
        id={`phone-account-connect-code-${plan}`}
        value={connect.pasted}
        onChange={connect.setPasted}
        placeholder={chatgpt ? t(`${M}.pastePlaceholderUrl`) : t(`${M}.pastePlaceholder`)}
        inputMode={chatgpt ? "url" : "text"}
        onSubmit={() => connect.finish()}
        trailing={connect.pasted ? null : <RowAction label={t(`${M}.pasteFromClipboard`)} onPress={() => void connect.paste()} />}
      />
      <PrimaryButton id={`phone-account-connect-finish-${plan}`} label={connect.busy ? t(`${M}.connecting`) : t(`${M}.finish`)} busy={connect.busy} disabled={!connect.pasted.trim()} onPress={() => connect.finish()} />
      <row gap={24} wrap>
        <RowAction label={chatgpt ? t(`${M}.openChatgptAgain`) : t(`${M}.openClaudeAgain`)} icon={glyph("arrow-up-right")} onPress={connect.reopen} />
        <RowAction label={t("mobile.common.cancel")} tone="muted" onPress={connect.cancel} />
      </row>
    </col>
  );
}
