import { useCallback, useEffect, useMemo, useRef } from "react";
import { useInterfacePreferences } from "@/shared/lib/interface-preferences";
import { useCallStage } from "./phone/calls/controller";
import { CoveredSurface } from "../../desktop-rune/ui/kit";
import { engine } from "../../desktop-rune/ui/kit/engine";
import { FullWindow } from "../../desktop-rune/ui/app/FullWindow";
import { chatAtEnd, chatFit } from "../../desktop-rune/ui/chat/chat-at-end";
import { ToastPlacementContext } from "../../desktop-rune/ui/kit/Toast";
import { useTokens, WindowPaintsBackground } from "../../desktop-rune/ui/theme";
import type { HostElement } from "../../desktop-rune/host/reconciler";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import { usePhoneInsets } from "./phone/insets";
import { barBase, PHONE_TOPBAR_H } from "./phone/PhoneChrome";
import { usePhoneNav } from "./phone/nav";
import { drawerTravel, noteWindowSize, pageCardTracks, pageTracks, setDrawerHost, useStageBackground, useWindowSize } from "./phone/stage";
import { ConnectComputerLayer } from "./computer/ConnectComputer";
import { ConnectServerLayer } from "./servers/ConnectServer";
import { ReportResponseLayer } from "./phone/ReportResponseSheet";
import { LegacyUnsentLayer } from "./phone/LegacyUnsentNotice";
import { AiConsentLayer } from "./phone/ai-consent/AiConsentLayer";
import "./phone/attachment-files";
import "./phone/save-file";
import { ViewLocationLayer } from "./phone/view-location/ViewLocationLayer";
import { CarPlayBridge } from "./carplay/CarPlayBridge";
import { usePhoneOnboardingShown } from "./phone/onboarding/state";
import { usePhoneFocusOpen } from "./phone/ConversationFocus";
import { installKeyboardReveal } from "./phone/keyboard-reveal";
import { useSocialAvailable } from "../../desktop-rune/ui/features/messages/social-source";

installKeyboardReveal();


/**
 * The phone's window: the shared Stella app (desktop-rune's FullWindow, with the phone's
 * navigation in place of the desktop top bar) between the status bar and the bottom bar.
 *
 * The keyboard moves it as the React Native app's ChatPane does, frame by frame in the engine
 * (`keyboard` prop: insets.keyboard here is only where the keyboard is headed, heard as it starts). A chat resting on its latest
 * message rides up with the keyboard whole, list and composer together, so the messages above the
 * composer stay in view; one scrolled back keeps its place while the composer rises over the
 * keyboard and the list's bottom gives way to it. Which one is decided as the keyboard starts up.
 *
 * The app is the page of packages/mobile's DrawerStage: a drawer opens behind it (in
 * `phone-drawer-host`, where PhoneChrome portals the drawers) and the page moves aside, shrinking
 * and veiled, so the drawer is never drawn over it.
 */
export function PhoneRoot() {
  const { reduceMotion } = useInterfacePreferences();
  useEffect(() => { engine.reduceMotion(reduceMotion); }, [reduceMotion]);
  const insets = usePhoneInsets();
  const t = useTokens();
  // One element for the life of the window, so a keyboard move re-lays out the app without
  // re-rendering it.
  const app = useMemo(() => <FullWindow />, []);
  const rides = useRef(true);
  const lastKeyboard = useRef(0);
  // As the keyboard starts to rise: a chat at its end rides up with it, after the keyboard has
  // taken the empty space under its last message (a short chat stays put, as in React Native).
  const slack = useRef(0);
  if (lastKeyboard.current < 1 && insets.keyboard >= 1) {
    // A viewer stays fixed to the window. Lift the chat underneath it instead of resizing it:
    // padding during a fling can make older engines reuse stale scroll hit ranges. The composer
    // is always visible over the viewer, so it needs the full lift even when chat is short.
    const overViewer = !!fileViewer.getSnapshot().fileId;
    rides.current = overViewer || chatAtEnd.current;
    slack.current = overViewer ? 0 : chatFit.slack;
  }
  lastKeyboard.current = insets.keyboard;
  const onboarding = usePhoneOnboardingShown();
  const base = onboarding ? insets.bottom : barBase(insets);
  // Toasts sit under the status bar and the top bar, across the screen's width.
  const toastPlace = useMemo(() => ({ top: insets.top + PHONE_TOPBAR_H + 4, left: insets.left + 12, right: insets.right + 12 }), [insets.top, insets.left, insets.right]);
  useEffect(() => {
    document.documentElement.dataset.stellaPhone = "true";
  }, []);

  const { shown } = usePhoneNav();
  const size = useWindowSize();
  const travel = drawerTravel(size.w);
  const swipeZones = useDrawerSwipeZones(size.w);
  // An opaque call can cover the animated welcome, a View or any tab. Let the
  // covered surfaces suspend their frames, preserving the page to return to.
  const calling = useCallStage();
  const zones = onboarding || calling ? undefined : swipeZones;
  const live = shown !== null;
  const tracks = useMemo(() => pageTracks(travel), [travel]);
  const card = useMemo(() => pageCardTracks(size.w), [size.w]);
  const stageBg = useStageBackground();
  const hostRef = useCallback((el: HostElement | null) => setDrawerHost(el), []);

  return (
    <window id="main">
      {/* Shown and hidden at once: an eased `hidden` would fade both drawers in a layer of their own. */}
      <col id="phone-drawer-host" ref={hostRef} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} motion={{ dur: 0 }} hidden={!live} />
      <col
        id="phone-stage"
        w="full"
        h="full"
        stage={tracks}
        clip={live ? 0 : undefined}
        edgeDrag={zones}
        stageDrag="open"
        onEdgeDrag={zones ? noop : undefined}
        onSize={(r) => noteWindowSize(r.w, r.h)}
      >
        <box id="phone-stage-card" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={stageBg ?? t.c.background} stage={card} motion={{ dur: 0 }} hidden={!live} inert />
        <col
          id="phone-safe-area"
          w="full"
          h="full"
          pt={insets.top}
          pb={base}
          pl={insets.left}
          pr={insets.right}
          keyboard={rides.current && !onboarding ? { lift: base, slack: slack.current } : { pad: [base, 0] }}
        >
          <WindowPaintsBackground.Provider value>
            <ToastPlacementContext.Provider value={toastPlace}>
              <CoveredSurface covered={calling}>{app}</CoveredSurface>
            </ToastPlacementContext.Provider>
          </WindowPaintsBackground.Provider>
        </col>
      </col>
      <ConnectComputerLayer />
      <ConnectServerLayer />
      <ReportResponseLayer />
      <LegacyUnsentLayer />
      <AiConsentLayer />
      <ViewLocationLayer />
      <CarPlayBridge />
    </window>
  );
}

const noop = () => {};

/**
 * packages/mobile's open pan (useDrawerOpenPan): a sideways swipe anywhere on the page pulls a
 * drawer open with the finger, the account drawer from the left on every tab and chat settings
 * from the right on the chat. The engine runs it (`stageDrag`): it follows the finger, and let go
 * past half the travel (a flick carries a fifth of a second ahead) it opens, short of it it
 * shuts. A row that scrolls sideways keeps its own pan. While a focus on one message or agent is
 * open the drawers hold still (RN's `useHoldDrawer` in FileViewerPanel).
 */
function useDrawerSwipeZones(width: number) {
  const { drawer, swiping } = usePhoneNav();
  const focused = usePhoneFocusOpen();
  // Without Messages (signed out, a trial, self-host) there's no conversations drawer to pull in.
  const messages = useSocialAvailable();
  if (focused && !drawer) return undefined;
  return drawer && !swiping ? undefined : { left: messages ? width : 0, right: width };
}
