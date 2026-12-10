import { createContext, useCallback, useContext, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useT } from "@/shared/i18n";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { setPendingComposerDraft } from "@/global/onboarding/chat/pending-handoff";
import { Markdown } from "../../../../desktop-rune/ui/chat/Markdown";
import { ChatTextColor } from "../../../../desktop-rune/ui/chat/chat-text";
import { useBubblePop } from "../../../../desktop-rune/ui/chat/bubble-pop";
import { InlineWorkingIndicator } from "../../../../desktop-rune/ui/chat/InlineWorkingIndicator";
import { rune } from "../../../../desktop-rune/ui/chat/engine";
import { StellaCharacter } from "../../../../desktop-rune/ui/kit/StellaCharacter";
import { alpha, font, useTokens, radius } from "../../../../desktop-rune/ui/theme";
import { GlassSheen } from "../../../../desktop-rune/ui/shell/glass";
import type { Layout, Loop, ScrollPos } from "../../../../desktop-rune/host/rune-jsx/props";
import { useComputerMode } from "../../computer/computer-mode";
import { useAccountComputers, usePairedComputers } from "../chat-settings/destination";
import { phoneGlass, rt, haptic } from "../kit";
import { AccountCard } from "./cards/AccountCard";
import { AiCard } from "./cards/AiCard";
import { openConnectAi, usePhoneAi } from "../connect-ai/ai-ready";
import { ComputerCard } from "./cards/ComputerCard";
import { GmailCard } from "./cards/GmailCard";
import { HelloCard } from "./cards/HelloCard";
import { ReadyCard } from "./cards/ReadyCard";
import { ThemeCard } from "./cards/ThemeCard";

import { CardFieldFocus } from "./card";
import { OnboardingComposer } from "./OnboardingComposer";
import { ShowcaseCard } from "./showcase/ShowcaseCard";
import { phoneOnboarding, type OnboardingStep } from "./state";
import { useOnboardingChat, type OnboardingEntry } from "./use-onboarding-chat";

// packages/mobile's app/onboarding.tsx: Stella's first conversation, one card per step under her
// lines, ending in the chat.

const HERO_SIZE = 76;
const HERO_ID = "hero";
const SCROLL_ID = "phone-onboarding-scroll";
const VISIBLE_MARGIN = 32;
const FINISH_HOLD_MS = 280;
const CARD_ENTER_HOLD_MS = 220;
const USER_TEXT = rt(17, 400, 0.51, 25.84);

/** What is inside the scroll's viewport: the showcase, the computer art and the hero pause off it. */
function createViewport() {
  const windowY = new Map<string, { y: number; h: number }>();
  let contentY = 0;
  let scrollY = 0;
  let height = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    setEntry(id: string, r: Layout) {
      windowY.set(id, { y: r.y, h: r.h });
      notify();
    },
    setContent(r: Layout) {
      contentY = r.y;
      notify();
    },
    setScroll(p: ScrollPos) {
      scrollY = p.y;
      height = p.viewport[1];
      notify();
    },
    setHeight(h: number) {
      height = h;
      notify();
    },
    offset(id: string): number | null {
      const entry = windowY.get(id);
      return entry ? entry.y - contentY : null;
    },
    isVisible(id: string) {
      const entry = windowY.get(id);
      if (!entry || height === 0) return true;
      const top = entry.y - contentY;
      return top + entry.h > scrollY + VISIBLE_MARGIN && top < scrollY + height - VISIBLE_MARGIN;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

type Viewport = ReturnType<typeof createViewport>;
const ViewportContext = createContext<Viewport | null>(null);

function useOnScreen(id: string) {
  const viewport = useContext(ViewportContext);
  const read = () => (viewport ? viewport.isVisible(id) : true);
  return useSyncExternalStore(viewport?.subscribe ?? noopSubscribe, read, read);
}

const noopSubscribe = () => () => {};

function OnScreen({ id, children }: { id: string; children: (onScreen: boolean) => ReactNode }) {
  return <>{children(useOnScreen(id))}</>;
}

export function OnboardingScreen() {
  const t = useT();
  const tokens = useTokens();
  const { hasConnectedAccount: signedIn, user } = useAuthSessionState();
  const email = signedIn ? (user?.email ?? null) : null;
  const computer = useComputerMode();
  const paired = usePairedComputers();
  const accountComputers = useAccountComputers(signedIn && computer === null);
  const hasComputer = computer !== null || (signedIn && (paired.length > 0 || (accountComputers?.length ?? 0) > 0));

  // A phone with a computer runs on that computer's AI; an account with one connected (or Stella's own, on a legacy plan) needs no connect card.
  const ai = usePhoneAi();
  const { entries, steps, currentStep, answers, typing, handoff, answer } = useOnboardingChat({ skipComputer: hasComputer, skipAi: ai.ready === true, skipGmail: !signedIn });
  const noAi = ai.ready === false;
  const [finishing, setFinishing] = useState(false);
  const finishingRef = useRef(false);

  const finish = useCallback((prompt?: string) => {
    if (finishingRef.current) return;
    finishingRef.current = true;
    setFinishing(true);
    haptic("medium");
    if (prompt) setPendingComposerDraft({ text: prompt, send: true });
    setTimeout(() => {
      // The chat focuses its composer when it mounts; landing there keeps the keyboard down, as in the RN app.
      __native.post(JSON.stringify({ cmd: "keyboard.dismiss" }));
      phoneOnboarding.finish();
    }, FINISH_HOLD_MS);
  }, []);

  const [viewport] = useState(createViewport);
  // The composer floats over the conversation, as in packages/mobile, so a card runs on under it
  // instead of stopping at a hard edge above it; the content clears it at the end.
  const [composerH, setComposerH] = useState(0);
  // While a card's own field has focus the composer steps aside (see CardFieldFocus); its draft stays here.
  const [cardField, setCardField] = useState(false);
  const [draft, setDraft] = useState("");
  const followEndRef = useRef(false);
  const pendingEntryScrollRef = useRef<string | null>(null);

  const lastEntry = entries[entries.length - 1];
  const intentRef = useRef<string | null>(null);
  const intent = `${lastEntry?.id ?? ""}|${typing ? 1 : 0}`;
  if (intentRef.current !== intent) {
    const firstRender = intentRef.current === null;
    intentRef.current = intent;
    if (firstRender && entries.length > 1) {
      const waiting = [...entries].reverse().find((entry) => entry.kind === "assistant");
      pendingEntryScrollRef.current = waiting?.id ?? null;
    } else if (typing) {
      followEndRef.current = true;
    } else if (lastEntry?.fresh && lastEntry.kind === "assistant") {
      followEndRef.current = false;
      if (entries.length > 1) pendingEntryScrollRef.current = lastEntry.id;
    } else if (lastEntry?.fresh) {
      followEndRef.current = true;
    }
  }

  const onCardField = useCallback((focused: boolean) => {
    // The field scrolls itself into view; following the end would pull it away.
    if (focused) followEndRef.current = false;
    setCardField(focused);
  }, []);

  const onContentSize = useCallback(() => {
    if (followEndRef.current) requestAnimationFrame(() => void rune().scroll.to(SCROLL_ID, "end", { animate: true }).catch(() => undefined));
  }, []);

  const onEntryLayout = useCallback(
    (id: string, r: Layout) => {
      viewport.setEntry(id, r);
      if (pendingEntryScrollRef.current !== id) return;
      const offset = viewport.offset(id);
      if (offset === null) return;
      pendingEntryScrollRef.current = null;
      requestAnimationFrame(() => void rune().scroll.to(SCROLL_ID, Math.max(0, offset - 8), { animate: true }).catch(() => undefined));
    },
    [viewport],
  );

  const proseFor = (step: OnboardingStep) =>
    step === "account" && signedIn
      ? t("mobile.onboarding.messages.accountSignedIn")
      : step === "ai" && !signedIn
        ? t("mobile.onboarding.messages.aiSignedOut")
        : step === "ready" && noAi
          ? t("mobile.onboarding.messages.readyNoAi")
          : t(`mobile.onboarding.messages.${step}`);

  // Connecting happens on the chat settings drawer's connect card, over the chat: onboarding ends first.
  const connectNow = useCallback(() => {
    finish();
    setTimeout(openConnectAi, FINISH_HOLD_MS + 60);
  }, [finish]);

  const cardFor = (step: OnboardingStep, fresh: boolean) => {
    const active = currentStep === step && !finishing;
    const answered = answers[step];
    switch (step) {
      case "hello":
        return <HelloCard active={active} answered={answered !== undefined} fresh={fresh} onContinue={() => answer("hello", "done")} />;
      case "showcase":
        return <OnScreen id={`assistant:${step}`}>{(onScreen) => <ShowcaseCard active={active} answered={answered !== undefined} onScreen={onScreen} onContinue={() => answer("showcase", "done")} />}</OnScreen>;
      case "computer":
        return <OnScreen id={`assistant:${step}`}>{(onScreen) => <ComputerCard active={active} answered={answered} onScreen={onScreen} onAnswer={(kind) => answer("computer", kind)} />}</OnScreen>;
      case "account":
        return <AccountCard active={active} answered={answered} signedIn={signedIn} email={email} onAnswer={(kind) => answer("account", kind)} />;
      case "ai":
        return <AiCard active={active} answered={answered} signedIn={signedIn} onConnect={connectNow} onAnswer={(kind) => answer("ai", kind)} />;
      case "gmail":
        return <GmailCard active={active} answered={answered} onAnswer={(kind) => answer("gmail", kind)} />;
      case "theme":
        return <ThemeCard active={active} answered={answered} onAnswer={(kind) => answer("theme", kind)} />;
      case "ready":
        return <ReadyCard active={active} fresh={fresh} noAi={noAi} onStart={finish} onConnect={connectNow} />;
    }
  };

  const index = Math.max(0, steps.indexOf(currentStep));
  const progress = (index + (finishing ? 1 : 0)) / steps.length;

  return (
    <ViewportContext.Provider value={viewport}>
      <CardFieldFocus.Provider value={onCardField}>
        <col id="phone-onboarding" w="full" h="full" grow={1} minH={0}>
          <row w="full" align="center" pt={6} pb={8} px={16}>
            <box grow={1} basis={0} />
            <ProgressTrack value={progress} label={t("mobile.onboarding.progressLabel", { current: String(index + 1), total: String(steps.length) })} />
            <row grow={1} basis={0} justify="end">
              <SkipPill label={t("mobile.onboarding.skipLabel")} text={t("mobile.onboarding.skip")} disabled={finishing} onPress={() => finish()} />
            </row>
          </row>

          <col w="full" grow={1} minH={0}>
          <col id={SCROLL_ID} w="full" grow={1} minH={0} scrollY onScroll={viewport.setScroll} onSize={(size) => viewport.setHeight(size.h)}>
            <col w="full" gap={14} px={12} pt={8} pb={(cardField ? 0 : composerH) + 24} onLayout={viewport.setContent} onSize={onContentSize}>
              <col w="full" onLayout={(r) => onEntryLayout(HERO_ID, r)}>
                <Hero />
              </col>
              {entries.map((entry) => (
                <col key={entry.id} w="full" onLayout={(r) => onEntryLayout(entry.id, r)}>
                  {entry.kind === "user" ? (
                    <UserBubble text={entry.text} fresh={entry.fresh} />
                  ) : (
                    <col w="full" gap={10}>
                      <AssistantBubble text={proseFor(entry.step)} step={entry.step} fresh={entry.fresh} />
                      <col w="full" loop={entry.fresh ? CARD_ENTER : undefined}>
                        {cardFor(entry.step, entry.fresh)}
                      </col>
                    </col>
                  )}
                </col>
              ))}
              <col w="full" mt={-4}>
                <InlineWorkingIndicator active={typing} exitImmediately={handoff} />
              </col>
            </col>
          </col>
          <TopFade />
          </col>

          {cardField ? null : (
            <col absolute={{ left: 0, right: 0, bottom: 0 }} px={12} pt={8} pb={8} onSize={(size) => setComposerH(size.h)}>
              <OnboardingComposer disabled={finishing} text={draft} onText={setDraft} onSend={finish} />
            </col>
          )}
        </col>
      </CardFieldFocus.Provider>
    </ViewportContext.Provider>
  );
}

/** How far what scrolls up fades out under the progress row (the hero's own top padding is past it, so nothing at rest is faded). */
const TOP_FADE = 18;

/** The page's colour easing out over the scroll's top edge, as the chat's top taper does, so a bubble or card scrolled up fades away instead of being cut off under the progress row. */
function TopFade() {
  const bg = useTokens().c.background;
  const at = (f: number): [number, string] => [f, alpha(bg, 1 - f * f * (3 - 2 * f))];
  return <box absolute={{ left: 0, top: 0, right: 0 }} h={TOP_FADE} inert gradient={{ angle: 180, stops: [at(0), at(1 / 3), at(2 / 3), at(1)] }} />;
}

const CARD_ENTER: Loop = {
  kind: "sequence",
  period: (CARD_ENTER_HOLD_MS + 380) / 1000,
  times: 1,
  ease: "easeOut",
  frames: [
    { at: 0, opacity: 0, y: 10 },
    { at: CARD_ENTER_HOLD_MS / (CARD_ENTER_HOLD_MS + 380), opacity: 0, y: 10 },
    { at: 1, opacity: 1, y: 0 },
  ],
};

function Hero() {
  const tokens = useTokens();
  const onScreen = useOnScreen(HERO_ID);
  return (
    <col w="full" align="center" gap={2} pt={10} pb={6}>
      <box w={HERO_SIZE} h={HERO_SIZE} center enter={{ opacity: 0, scale: 0.6, y: 8, dur: 0.5, bounce: 0.35 }}>
        <StellaCharacter size={HERO_SIZE} state="idle" eyeColor={tokens.c.background} paused={!onScreen} />
      </box>
      <text {...rt(24, 600, -0.6, undefined, font.display)} color={tokens.c.textStrong} loop={WORDMARK_ENTER}>
        Stella
      </text>
    </col>
  );
}

const WORDMARK_ENTER: Loop = {
  kind: "sequence",
  period: 0.6,
  times: 1,
  ease: "easeOut",
  frames: [
    { at: 0, opacity: 0 },
    { at: 0.3, opacity: 0 },
    { at: 1, opacity: 1 },
  ],
};

function AssistantBubble({ text, step, fresh }: { text: string; step: OnboardingStep; fresh: boolean }) {
  const tokens = useTokens();
  const [arrivedAt] = useState(() => (fresh ? performance.now() : undefined));
  const pop = useBubblePop(arrivedAt, [0, 1]);
  return (
    <col selfAlign="start" maxW="92%" px={14} py={9} radius={radius["4xl"]} clip={radius["4xl"]} fill={tokens.c.chatAssistantBubbleFillTop} gradient={tokens.gradient.assistantBubble} loop={pop.loop}>
      <ChatTextColor.Provider value={tokens.c.chatAssistantBubbleText}>
        <Markdown text={text} cacheKey={`onboarding-phone:${step}`} hideHorizontalRules />
      </ChatTextColor.Provider>
    </col>
  );
}

function UserBubble({ text, fresh }: { text: string; fresh: boolean }) {
  const tokens = useTokens();
  const [arrivedAt] = useState(() => (fresh ? performance.now() : undefined));
  const pop = useBubblePop(arrivedAt, [1, 1]);
  return (
    <col selfAlign="end" maxW="80%" px={14} py={9} radius={radius["4xl"]} fill={tokens.c.chatUserBubbleFill} loop={pop.loop}>
      <text {...USER_TEXT} color={tokens.c.chatUserBubbleText}>
        {text}
      </text>
    </col>
  );
}

function ProgressTrack({ value, label }: { value: number; label: string }) {
  const tokens = useTokens();
  const pct = Math.round(Math.max(0.04, Math.min(1, value)) * 1000) / 10;
  return (
    <box role="progressbar" label={label} w={96} h={4} radius={radius.full} clip={2} fill={tokens.c.muted}>
      <box h={4} radius={radius.full} w={`${pct}%`} fill={tokens.c.primary} motion={{ dur: 0.42, bounce: 0.1 }} />
    </box>
  );
}

function SkipPill({ label, text, disabled, onPress }: { label: string; text: string; disabled: boolean; onPress: () => void }) {
  const tokens = useTokens();
  const m = phoneGlass(tokens);
  return (
    <box id="phone-onboarding-skip" role="button" label={label} focusable={!disabled} px={16} py={8} radius={999} fx={m.fx} fill={m.fill} border={m.border} pressScale={0.92} onPress={disabled ? undefined : onPress}>
      <GlassSheen radius={18} />
      <text {...rt(15, 500, -0.2)} color={tokens.c.textStrong}>
        {text}
      </text>
    </box>
  );
}
