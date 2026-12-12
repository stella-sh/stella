// The call's runtime, mounted once at the app root: feeds the controller the live call views,
// holds the call page (its WebView over the stage's video slot, or a 1×1 box while no stage
// shows; on Linux the page's screencast drawn in the slot), rings for incoming calls, and takes
// the call's keyboard shortcuts.

import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { messageSoundUrl } from "@stella/contracts/message-sound";
import { useT } from "@/shared/i18n";
import { useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { Icon, showToast } from "../../kit";
import { fixed, fontSize, layer, look, radius, useTokens } from "../../theme";
import { menuSurface } from "../../kit/Menu";
import { useViewport } from "../../kit/viewport";
import { useWindowKeys } from "../../shell/window-keys";
import { PersonAvatar } from "../messages/PersonAvatar";
import { messagesNav } from "../messages/messages-nav";
import { handleBesideName, nameInText } from "../messages/person-name";
import { callPage, calls, canHostCalls, setCallPagePost, useCall } from "./call-controller";
import { CallIcons } from "./call-icons";
import { callUi, useCallUi, type Rect } from "./call-ui";
import { CALL_GREEN, callLook } from "./CallControls";
import { ScreenPicker } from "./ScreenPicker";
import { ScreenRecordRuntime } from "./ScreenRecord";
import { useCallsAvailable } from "./calls-available";

const NAME = look(fontSize.md, 650, { lh: 1.25, em: -0.01 });
const SMALL = look(fontSize.sm, 450, { lh: 1.35 });
const RING_EVERY_MS = 2_600;
const RING_VOLUME = 0.32;
const HIDDEN: Rect = { x: 0, y: 0, w: 1, h: 1 };
const PICKER_SHARE = 0.8;
/** WebView2 squeezes its screen picker's list of screens and windows to nothing in a page shorter than this. */
const PICKER_MIN_H = 600;
const CARD_W = 340;

const useCallPageOpen = () =>
  useSyncExternalStore(
    (l) => {
      const off = callPage.subscribe(l);
      return () => void off();
    },
    () => callPage.isOpen,
  );
/** Which page this is (0 while none): a restart after the page's host died makes a new one, which needs its layout again. */
const useCallPageEpoch = () =>
  useSyncExternalStore(
    (l) => {
      const off = callPage.subscribe(l);
      return () => void off();
    },
    () => callPage.epoch,
  );
const useCallPageWanted = () =>
  useSyncExternalStore(
    (l) => {
      const off = callPage.subscribe(l);
      return () => void off();
    },
    () => callPage.wanted(),
  );

/** Where the call page goes: the screen picker's large box, the stage's slot, or out of the way. */
function usePageRect(): { rect: Rect; visible: boolean; picking: boolean } {
  const state = useCall();
  const ui = useCallUi();
  const windowW = useViewport((w) => w, state.picking);
  const windowH = useViewport((_, h) => h, state.picking);
  if (state.picking && windowW > 1 && windowH > 1) {
    const w = Math.round(windowW * PICKER_SHARE);
    const h = Math.min(Math.round(windowH), Math.max(PICKER_MIN_H, Math.round(windowH * PICKER_SHARE)));
    return { rect: { x: Math.round((windowW - w) / 2), y: Math.round((windowH - h) / 2), w, h }, visible: true, picking: true };
  }
  if (ui.slot && ui.slot.conversationId === state.conversationId && ui.slot.w > 1 && ui.slot.h > 1) return { rect: ui.slot, visible: true, picking: false };
  return { rect: HIDDEN, visible: false, picking: state.picking };
}

/** Keeps the page told whether its stage shows, which tile is large, and the theme. */
function useLayoutToPage(visible: boolean) {
  const state = useCall();
  const epoch = useCallPageEpoch();
  const dark = useTokens().dark;
  useEffect(() => {
    if (epoch) callPage.send({ t: "layout", layout: { visible, focus: state.focus, dark } });
  }, [epoch, visible, state.focus, dark]);
}

/** The screen picker draws inside the page's own box: while it is open the page is large, over a dimmed window. */
function PickerScrim({ picking }: { picking: boolean }) {
  if (!picking) return null;
  return <box id="call-picker-scrim" fixed absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} raise={layer.dialog - 1} fill={callLook(useTokens()).scrim} enter={{ opacity: 0, dur: 0.16 }} onPress={() => calls.cancelPicking()} />;
}

/** Windows and macOS: the page's WebView in the main window. */
function CallWebView() {
  const wanted = useCallPageWanted();
  const epoch = useCallPageEpoch();
  const { rect, visible, picking } = usePageRect();
  useLayoutToPage(visible);
  if (!wanted) return null;
  return (
    <>
      <PickerScrim picking={picking} />
      <box id="call-page-box" fixed absolute={{ left: rect.x, top: rect.y }} w={rect.w} h={rect.h} raise={picking ? layer.dialog : 1} radius={visible ? radius.xl : 0} clip={visible ? radius.xl : 0}>
        <webview
          key={epoch}
          id={callPage.elementId}
          w="full"
          h="full"
          transparent
          url={callPage.url}
          protocols={[callPage.scheme]}
          microphone
          radius={visible ? radius.xl : 0}
          onRequest={(r) => {
            void callPage.request(r.url).then((res) =>
              stella.engine.webview
                .respond(r.rid, { status: res.status, headers: { "content-type": res.status === 200 ? "text/html; charset=utf-8" : "text/plain; charset=utf-8" }, body: res.body })
                .catch(() => {}),
            );
          }}
          onMessage={(m) => callPage.receive(m.data)}
          onCrashed={(e) => callPage.lost(e.reason)}
          onError={(error) => callPage.lost(error)}
        />
      </box>
    </>
  );
}

/** Linux: the page runs in headless Chromium; its stage arrives as frames, drawn in the slot, and clicks go back. */
function CallScreencast() {
  const open = useCallPageOpen();
  const epoch = useCallPageEpoch();
  const { rect, visible, picking } = usePageRect();
  const [src, setSrc] = useState<string | undefined>(undefined);
  const pressed = useRef(false);
  useLayoutToPage(visible);
  useEffect(() => {
    if (!open) return;
    const off = callPage.frames(setSrc);
    return () => {
      off();
      setSrc(undefined);
    };
  }, [open]);
  useEffect(() => {
    if (epoch) callPage.setStage({ w: Math.max(1, Math.round(rect.w)), h: Math.max(1, Math.round(rect.h)), scale: globalThis.devicePixelRatio || 1, visible });
  }, [epoch, rect.w, rect.h, visible]);
  if (!open || !visible) return null;
  return (
    <>
      <PickerScrim picking={picking} />
      <surface
        id="call-page-screencast"
        fixed
        absolute={{ left: rect.x, top: rect.y }}
        w={rect.w}
        h={rect.h}
        raise={picking ? layer.dialog : 1}
        radius={radius.xl}
        src={src}
        fit="stretch"
        fill={callLook(useTokens()).stage}
        onPointer={(p) => {
          if (p.kind === "down" && p.button === "left") pressed.current = true;
          if (p.kind === "up" && pressed.current) {
            pressed.current = false;
            callPage.click(p.x, p.y);
          }
          if (p.kind === "leave") pressed.current = false;
        }}
      />
    </>
  );
}

/** A quiet repeating chime while a call rings this account. */
function useRingSound(ringing: boolean) {
  useEffect(() => {
    if (!ringing) return;
    const audio = new Audio(messageSoundUrl("marimba"));
    audio.volume = RING_VOLUME;
    const play = () => {
      audio.currentTime = 0;
      void audio.play().catch(() => {});
    };
    play();
    const timer = setInterval(play, RING_EVERY_MS);
    return () => {
      clearInterval(timer);
      audio.pause();
    };
  }, [ringing]);
}

const windowFocused = () => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();

/** An OS notification for each new ring while the window isn't in front. */
function useRingNotifications(rings: SocialIncomingCall[]) {
  const t = useT();
  const shown = useRef(new Set<string>());
  useEffect(() => {
    const live = new Set(rings.map((r) => r.callId));
    for (const ring of rings) {
      if (shown.current.has(ring.callId)) continue;
      shown.current.add(ring.callId);
      if (windowFocused()) continue;
      // A click on it brings the window forward, where the ring's card is.
      void stella.engine
        .notify({
          id: `call-${ring.callId}`,
          title: ring.kind === "group" ? ring.title : nameInText(ring.from, t("messages.someone"), true),
          body: ring.kind === "group" ? t("calls.incoming.notifyGroup", { name: nameInText(ring.from, t("messages.someone")) }) : t("calls.incoming.notify"),
          urgency: "critical",
        })
        .catch(() => {});
    }
    for (const callId of shown.current) if (!live.has(callId)) shown.current.delete(callId);
  }, [rings, t]);
}

function RingButton({ id, label, icon, fill, hover, onPress }: { id: string; label: string; icon: typeof CallIcons.Phone; fill: string; hover: string; onPress: () => void }) {
  const tk = useTokens();
  return (
    <box id={id} role="button" label={label} title={label} focusable w={44} h={44} center shrink={false} radius={radius.full} fill={fill} hover={hover} pressScale={0.92} focusRing={{ width: 2, offset: 2, color: tk.c.ring }} noWindowDrag onPress={onPress}>
      <Icon icon={icon} size={20} color={fixed.white} />
    </box>
  );
}

function IncomingCard({ ring }: { ring: SocialIncomingCall }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const surface = menuSurface(tk);
  const group = ring.kind === "group";
  const guard = handleBesideName(ring.from);
  const accept = () => {
    messagesNav.select(ring.conversationId);
    void calls.answer(ring);
  };
  return (
    <row
      id={`call-incoming-${ring.callId}`}
      role="alertdialog"
      label={t("calls.incoming.title")}
      w={CARD_W}
      pl={14}
      pr={12}
      py={12}
      gap={12}
      align="center"
      radius={radius["4xl"]}
      fx={surface.fx}
      fill={surface.fill}
      border={surface.border}
      shadows={surface.shadows}
      noWindowDrag
      enter={{ opacity: 0, y: -10, scale: 0.97, dur: 0.28, bounce: 0.12 }}
      exit={{ opacity: 0, y: -6, dur: 0.16 }}
    >
      <box w={52} h={52} center shrink={false}>
        <box absolute={{ left: 0, top: 0 }} w={52} h={52} radius={radius.full} border={CALL_GREEN} borderWidth={2} loop={{ kind: "opacity", period: 1.3, low: 0.15, high: 0.9, essential: true }} inert />
        <PersonAvatar id={ring.from.id} name={ring.from.name} src={ring.from.avatarUrl} size={44} />
      </box>
      <col grow={1} shrink minW={0} gap={1}>
        <row gap={5} align="center" minW={0}>
          <text {...NAME} color={tk.c.textStrong} nowrap truncate shrink minW={0}>
            {group ? ring.title : ring.from.name}
          </text>
          {!group && guard ? (
            <text {...SMALL} color={tk.c.textWeak} nowrap shrink={false}>
              {guard}
            </text>
          ) : null}
        </row>
        <text {...SMALL} color={tk.c.textWeak} nowrap truncate>
          {group ? t("calls.incoming.group", { name: nameInText(ring.from, t("messages.someone")) }) : t("calls.incoming.title")}
        </text>
      </col>
      <RingButton id={`call-decline-${ring.callId}`} label={t("calls.incoming.decline")} icon={CallIcons.PhoneOff} fill={l.redFill} hover={l.redHover} onPress={() => void calls.decline(ring)} />
      <RingButton id={`call-accept-${ring.callId}`} label={t("calls.incoming.accept")} icon={CallIcons.Phone} fill={CALL_GREEN} hover={l.greenHover} onPress={accept} />
    </row>
  );
}

function IncomingCalls({ rings }: { rings: SocialIncomingCall[] }) {
  useRingSound(rings.length > 0);
  useRingNotifications(rings);
  if (rings.length === 0) return null;
  return (
    <col id="call-incoming" fixed absolute={{ top: 56, right: 16 }} raise={layer.toast} gap={10} align="end">
      {rings.map((ring) => (
        <IncomingCard key={ring.callId} ring={ring} />
      ))}
    </col>
  );
}

/** Feeds the controller the live call it is in, and notes when a call this device was in ends. */
function useCallFeeds(): SocialIncomingCall[] {
  const state = useCall();
  const local = useLocalOwnerMode();
  const view = useBackendView("social.calls", local ? "skip" : {});
  const mine = view.value?.mine ?? null;
  const conversationId = state.phase !== "idle" ? state.conversationId : null;
  const live = useBackendView("social.call", conversationId && !local ? { conversationId } : "skip");
  useEffect(() => {
    if (!conversationId || live.status !== "ready") return;
    const value = live.value;
    if (value && value.conversationId !== conversationId) return;
    calls.setCall(value);
  }, [conversationId, live.status, live.value]);
  const was = useRef<{ conversationId: string | null; joinedAt: number | null; phase: string }>({ conversationId: null, joinedAt: null, phase: "idle" });
  useEffect(() => {
    const prev = was.current;
    if (prev.phase !== "idle" && state.phase === "idle" && prev.conversationId && prev.joinedAt) callUi.ended(prev.conversationId, Date.now() - prev.joinedAt);
    if (state.phase !== "idle") callUi.clearEnded();
    was.current = { conversationId: state.conversationId, joinedAt: state.joinedAt, phase: state.phase };
  }, [state.phase, state.conversationId, state.joinedAt]);
  const incoming = view.value?.incoming ?? [];
  return incoming.filter((ring) => ring.conversationId !== mine?.conversationId && ring.conversationId !== conversationId);
}

function useCallShortcuts() {
  const state = useCall();
  useWindowKeys(
    ["mod+shift+m", "mod+shift+d"],
    (e) => {
      if (e.chord === "mod+shift+m") calls.toggleMute();
      else if (e.chord === "mod+shift+d") calls.toggleDeafen();
      else return false;
    },
    state.phase !== "idle",
  );
}

function useCallErrors() {
  const t = useT();
  const error = useCall().error;
  useEffect(() => {
    if (error) showToast({ title: t("calls.errorTitle"), description: error.startsWith("calls.errors.") ? t(error) : error, variant: "error" });
  }, [error, t]);
}

/** Calls' always-mounted pieces (the page, the picker, ringing). Nothing at all where this device can't be in a call or the server has no calls: no ringing to answer. */
export const CallRuntime = memo(function CallRuntime() {
  const available = useCallsAvailable();
  return canHostCalls() && available ? <CallRuntimeHere /> : null;
});

const CallRuntimeHere = memo(function CallRuntimeHere() {
  const rings = useCallFeeds();
  useCallShortcuts();
  useCallErrors();
  useEffect(() => {
    setCallPagePost((message) => stella.engine.webview.post(callPage.elementId, message).then(() => undefined));
  }, []);
  return (
    <>
      {callPage.kind === "chromium" ? <CallScreencast /> : <CallWebView />}
      <ScreenPicker />
      <ScreenRecordRuntime />
      <IncomingCalls rings={rings} />
    </>
  );
});