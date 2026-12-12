import { backendClient, readBackendAccountSubject, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { translateNow as t } from "@/shared/i18n";
import { onPhoneEvent, phonePost, phoneRequest } from "../../native/app";
import { postBackend, uuid } from "../../native/push";
import { phoneCalls, type CallEvent } from "./controller";

type Token = { kind: "token"; owner: string; token: string; apnsToken?: string; development: boolean; appId: string };
const KEY = "stella-phone-call-registration";
const pushes = () => __native.env.env.STELLA_PUSH !== "0";
let registered: { owner: string; deviceId: string } | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let latest: Token | null = null;
let sending = Promise.resolve();

function sendToken(e: Token) {
  if (!pushes() || registered?.owner !== e.owner) return;
  latest = e;
  const { deviceId } = registered;
  clearTimeout(retry);
  sending = sending.then(async () => {
    if (e !== latest || registered?.deviceId !== deviceId || e.owner !== readBackendAccountSubject()) return;
    const { token, apnsToken, appId, development } = e;
    const response = await postBackend("/api/mobile/call-token", { mobileDeviceId: deviceId, token, apnsToken, appId, development, platform: __native.env.platform }).catch(() => null);
    if (!response?.ok && latest === e) retry = setTimeout(() => sendToken(e), 60_000);
  });
}

export function syncCallWords() {
  if (!registered) return;
  const words = { incoming: t("calls.incoming.title"), ongoing: t("calls.inCall"), answer: t("calls.incoming.accept"), decline: t("calls.incoming.decline"), end: t("calls.leave") };
  phonePost({ cmd: "rtc.register", ...registered, words });
}

function register(owner: string) {
  if (registered?.owner === owner) return;
  const last = __native.storageGet(KEY)?.split(":");
  const deviceId = last?.[0] === owner && last[1] ? last[1] : uuid();
  registered = { owner, deviceId };
  __native.storageSet(KEY, `${owner}:${deviceId}`);
  syncCallWords();
}

export async function unregisterCalls() {
  const registeredId = registered?.deviceId ?? __native.storageGet(KEY)?.split(":")[1];
  if (!registeredId) return;
  registered = null;
  latest = null;
  clearTimeout(retry);
  __native.storageRemove(KEY);
  phonePost({ cmd: "rtc.register", owner: null, deviceId: registeredId, words: {} });
  if (pushes()) await postBackend("/api/mobile/call-token/unregister", { mobileDeviceId: registeredId }).catch(() => {});
}

export async function startPhoneCalls() {
  const native = await phoneRequest<{ version: number }>("rtc.init").catch(() => null);
  if (native?.version !== 1) return;
  onPhoneEvent<CallEvent | Token>("rtc", (e) => e.kind === "token" ? sendToken(e) : phoneCalls.event(e));
  document.addEventListener("visibilitychange", phoneCalls.visibility);
  let inbox: (() => void) | undefined;
  let rings: (() => void) | undefined;
  let owner: string | null = null;
  function listen() {
    const subject = readBackendAccountSubject();
    if (owner === subject) return;
    inbox?.();
    rings?.();
    rings = undefined;
    phoneCalls.available(false);
    if (owner) void unregisterCalls();
    owner = subject;
    if (!subject) return;
    inbox = backendClient.watch("social.inbox", {}, (value) => {
      if (owner !== subject) return;
      const available = value.callsAvailable === true && !!value.me;
      phoneCalls.available(available);
      if (!available || (value as { subscriber?: boolean }).subscriber === false) {
        rings?.();
        rings = undefined;
        phoneCalls.incoming([]);
        void unregisterCalls();
        return;
      }
      register(subject);
      rings ??= backendClient.watch("social.calls", {}, (state) => phoneCalls.incoming(state.incoming));
    });
  }
  subscribeBackendAccount(listen);
  listen();
}