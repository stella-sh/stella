import { Button } from "../../../kit";
import { lazyScreen, useLazyReady } from "../../../kit/lazy";
import { SettingsSelect } from "../../../settings/parts";
import { useOnboardingChat as useOnboardingChatSheet } from "./onboarding-chat.styles";
import { radius, useTokens } from "../../../theme";
import { useFullShellChat } from "../../shared/full-shell.chat.styles";
import { useFullShellLayout } from "../../shared/full-shell.layout.styles";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { InlineWorkingIndicator } from "@/chat/InlineWorkingIndicator";
import { Markdown } from "@/chat/Markdown";
import type { StellaCharacterState } from "@/ui/stella-character/rig-model";
import { StellaCharacter, type StellaMarkHandle } from "../../../kit/StellaCharacter";
import { LOCALE_NATIVE_LABELS, useI18n, useT } from "@/shared/i18n";
import { useWindowFocus } from "@/shared/hooks/use-window-focus";
import { OnboardingComposer } from "./OnboardingComposer";
import { SignInCard } from "./cards/SignInCard";
import { ExtrasCard } from "./cards/ExtrasCard";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { startUsageNudges } from "@/features/nudges/usage-nudges-store";
import { useDesktopServerState } from "@/global/self-host/self-host-store";
import { useSelfHostedServer, useServerDiscovery } from "@/platform/backend/server-discovery";
import type { OnboardingChatStep } from "@/global/onboarding/chat/onboarding-chat-flow";
import {
  useOnboardingChat,
  type OnboardingChatEntry,
  type OnboardingChatHandoff,
} from "@/global/onboarding/chat/use-onboarding-chat";
import {
  clearOnboardingDraft,
  readOnboardingDraft,
  writeOnboardingDraft,
} from "@/global/onboarding/chat/pending-handoff";

const LegalDialogView = lazyScreen(() => import("../../legal/LegalDialog"), (module) => module.LegalDialog);

type OnboardingChatProps = {
  isAuthenticated: boolean;
  onComplete: (handoff: OnboardingChatHandoff) => void;
};

type LegalDocument = "terms" | "privacy";

const MARK_SIZE_PX = 40;
const MARK_OFFSET_PX = MARK_SIZE_PX + 6;
const SPEAKING_MS = 1600;
const SCROLL_ID = "obc-scroll";
const INDICATOR_KEY = "__indicator";
const entryElementId = (id: string) => `obc-entry-${id}`;

const STEP_MOODS: Record<OnboardingChatStep, StellaCharacterState> = {
  signin: "listening",
  extras: "happy",
};

const LegalLine = memo(function LegalLine({
  onOpen,
}: {
  onOpen: (document: LegalDocument) => void;
}) {
  const s = useOnboardingChatSheet();
  const t = useT();
  const parts = t("onboarding.legalFooter").split(/\{(\w+)\}/);
  const links: Record<string, string> = { terms: t("onboarding.termsOfService"), privacy: t("onboarding.privacyPolicy") };
  return (
    <text
      w="full"
      {...s.obcLegal}
      spans={parts.map((part, index) =>
        index % 2 === 0 || !links[part]
          ? { t: index % 2 === 0 ? part : `{${part}}` }
          : { t: links[part], href: part, c: s.obcLegalLink.color, u: s.obcLegalLink.color },
      )}
      onLink={(href) => onOpen(href as LegalDocument)}
    />
  );
});

const OnboardingPromptComposer = memo(function OnboardingPromptComposer({
  disabled,
  onSendText,
}: {
  disabled: boolean;
  onSendText: (text: string) => void;
}) {
  const [message, setMessage] = useState<string>(readOnboardingDraft);
  const handleChange = useCallback((next: string) => {
    setMessage(next);
    writeOnboardingDraft(next);
  }, []);
  const handleSend = useCallback(() => {
    const text = message.trim();
    if (!text) return;
    clearOnboardingDraft();
    onSendText(text);
  }, [message, onSendText]);
  return <OnboardingComposer value={message} onChange={handleChange} onSend={handleSend} disabled={disabled} />;
});

export function OnboardingChat({ isAuthenticated, onComplete }: OnboardingChatProps) {
  const s = useOnboardingChatSheet();
  const tokens = useTokens();
  const sFullShellChat = useFullShellChat();
  const sFullShellLayout = useFullShellLayout();
  const t = useT();
  const { locale, setLocale, supportedLocales } = useI18n();
  const windowFocused = useWindowFocus();
  const [activeLegalDoc, setActiveLegalDoc] = useState<LegalDocument | null>(null);
  const legalDialogReady = useLazyReady(activeLegalDoc !== null, LegalDialogView);
  const markRef = useRef<StellaMarkHandle | null>(null);

  const canConnectGmail =
    isAuthenticated && Boolean(window.desktop?.nativeIntegrations?.enable);
  const {
    entries,
    steps,
    currentStep,
    answers,
    indicator,
    exiting,
    answer,
    finish,
  } = useOnboardingChat({
    onFinished: (handoff) => {
      recordAnonymousCount({ type: "engine_chosen" });
      onComplete(handoff);
    },
  });

  useEffect(() => {
    startUsageNudges(false);
  }, []);

  const handleSendText = useCallback(
    (text: string) => {
      finish({ composerDraft: { text, send: true } });
    },
    [finish],
  );

  const handleSkipAll = useCallback(() => finish({}), [finish]);

  const localeOptions = useMemo(
    () =>
      supportedLocales.map((code) => ({
        value: code,
        label: LOCALE_NATIVE_LABELS[code],
      })),
    [supportedLocales],
  );

  const lastEntryId = entries[entries.length - 1]?.id ?? null;
  const lastEntryKind = entries[entries.length - 1]?.kind ?? null;
  const firstEntryId = entries[0]?.id ?? null;
  const scrolledOnceRef = useRef(false);
  const followRef = useRef(false);
  const land = useCallback(
    (animate: boolean) => {
      if (!lastEntryId) return;
      if (lastEntryKind === "assistant") {
        if (lastEntryId === firstEntryId) void stella.engine.scroll.to(SCROLL_ID, 0, { animate });
        else void stella.engine.scroll.intoView(entryElementId(lastEntryId));
        return;
      }
      void stella.engine.scroll.to(SCROLL_ID, "end", { animate });
    },
    [lastEntryId, lastEntryKind, firstEntryId],
  );
  useLayoutEffect(() => {
    if (!lastEntryId) return;
    const first = !scrolledOnceRef.current;
    scrolledOnceRef.current = true;
    followRef.current = first;
    land(!first);
  }, [lastEntryId, land]);

  useEffect(() => {
    if (!indicator.active) return;
    void stella.engine.scroll.to(SCROLL_ID, "end", { animate: true });
  }, [indicator.active]);

  const contentY = useRef(0);
  const rowY = useRef(new Map<string, number>());
  const [markTop, setMarkTop] = useState<number | null>(null);
  let lastAssistantId: string | null = null;
  let lastFreshAssistantId: string | null = null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== "assistant") continue;
    if (lastAssistantId === null) lastAssistantId = entry.id;
    if (lastFreshAssistantId === null && entry.fresh) lastFreshAssistantId = entry.id;
    if (lastAssistantId !== null && lastFreshAssistantId !== null) break;
  }
  const markTarget = indicator.active || indicator.handoff ? INDICATOR_KEY : lastAssistantId;
  const markTargetRef = useRef(markTarget);
  markTargetRef.current = markTarget;
  const placeMark = useCallback(() => {
    const target = markTargetRef.current;
    if (!target) return;
    const y = rowY.current.get(target);
    if (y === undefined) return;
    setMarkTop(y - contentY.current - MARK_OFFSET_PX);
  }, []);
  useLayoutEffect(() => placeMark(), [placeMark, markTarget, entries.length]);
  const noteRowCache = useRef(new Map<string, (r: { y: number }) => void>());
  const noteRow = useCallback(
    (key: string) => {
      let handler = noteRowCache.current.get(key);
      if (!handler) {
        handler = (r: { y: number }) => {
          rowY.current.set(key, r.y);
          if (key === markTargetRef.current) placeMark();
        };
        noteRowCache.current.set(key, handler);
      }
      return handler;
    },
    [placeMark],
  );

  const [speaking, setSpeaking] = useState(false);
  useEffect(() => {
    if (!lastFreshAssistantId) return;
    setSpeaking(true);
    const timer = window.setTimeout(() => setSpeaking(false), SPEAKING_MS);
    return () => window.clearTimeout(timer);
  }, [lastFreshAssistantId]);

  const progressCount = exiting ? steps.length : steps.indexOf(currentStep);

  const mood: StellaCharacterState = exiting
    ? "celebrate"
    : indicator.active
      ? "writing"
      : speaking
        ? "speaking"
        : STEP_MOODS[currentStep];

  const selfHosted = useSelfHostedServer();
  const discovery = useServerDiscovery();
  const serverState = useDesktopServerState();
  const serverName = discovery?.name || serverState?.name || "";
  const proseFor = (step: OnboardingChatStep): string => {
    if (step === "signin" && selfHosted) {
      return t("selfHost.onboarding.prose", { name: serverName });
    }
    return t(`onboarding.chat.messages.${step}`);
  };

  const cardFor = (step: OnboardingChatStep): ReactNode => {
    const active = currentStep === step && !exiting;
    const answered = answers[step];
    switch (step) {
      case "signin":
        return (
          <SignInCard active={active} answered={answered} onStartChat={() => finish()} onAnswer={(kind) => {
              recordAnonymousCount({ type: "engine_chosen" });
              answer(step, kind);
            }} />
        );
      case "extras":
        return (
          <ExtrasCard active={active} answered={answered} canConnectGmail={canConnectGmail} onAnswer={(kind) => {
              markRef.current?.sparkle();
              answer(step, kind);
            }} />
        );
      default: {
        const exhaustive: never = step;
        return exhaustive;
      }
    }
  };

  const rowGap = (index: number) => (index > 0 ? s.obcRowAfter : null);

  const renderEntry = (entry: OnboardingChatEntry, index: number) => {
    const enter = entry.fresh ? { opacity: 0, y: 14, scale: 0.84, dur: 0.36, bounce: 0.25 } : undefined;
    const isLast = index === entries.length - 1;
    return (
      <col id={entryElementId(entry.id)} {...s.obcRow} {...rowGap(index)} key={entry.id} onLayout={noteRow(entry.id)}>
        <col {...s.obcItemAssistant} enter={enter}>
          <col {...sFullShellChat.assistantMessageText}>
            <Markdown text={proseFor(entry.step)} cacheKey={`onboarding:${entry.step}`} hideHorizontalRules />
          </col>
          {cardFor(entry.step)}
          {isLast ? <LegalLine onOpen={setActiveLegalDoc} /> : null}
        </col>
      </col>
    );
  };

  return (
    <col {...s.obcSurface} {...((exiting || undefined) ? s.obcSurfaceExiting : null)}>
      {activeLegalDoc !== null && legalDialogReady ? (
        <LegalDialogView
          document={activeLegalDoc}
          onOpenChange={(open) => {
            if (!open) setActiveLegalDoc(null);
          }}
        />
      ) : null}

      <row {...s.obcDragbar}>
        <row absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} align="center" justify="center" inert>
          <row {...s.obcProgress} w={240} maxW="30%" role="progressbar" label={t("onboarding.chat.progress")}>
            {steps.map((step, index) => {
              const state = index < progressCount ? "done" : index === progressCount ? "current" : undefined;
              return (
                <row {...s.obcProgressSeg} key={step}>
                  <box h="full" radius={radius.full} fill={tokens.c.primary} w={state === "done" ? "full" : state === "current" ? "35%" : 0} opacity={state === "current" ? 0.55 : 1} layout={0.7} motion={{ dur: 0.7 }} />
                </row>
              );
            })}
          </row>
        </row>
        <col {...s.obcDragbarLang}>
          <SettingsSelect id="onboarding-language" value={locale} aria-label={t("common.language")} onValueChange={(value) => setLocale(value)} options={localeOptions} />
        </col>
        <Button size="sm" variant="ghost" disabled={exiting} onPress={handleSkipAll}>
          {t("onboarding.chat.skipSetup")}
        </Button>
      </row>

      <col {...sFullShellLayout.fullBodyMain}>
        <col w="full" {...sFullShellLayout.chatViewportRegion}>
          <col id={SCROLL_ID} w="full" {...sFullShellLayout.sessionContent} {...s.obcScroll} onPress={() => (followRef.current = false)}>
            <col {...s.obcContent} pt={108} w="full" maxW={800} onLayout={(r) => {
                contentY.current = r.y;
                placeMark();
                if (followRef.current) land(false);
              }}>
              <col {...s.obcMark} absolute={{ left: 24, top: markTop ?? 0 }} {...(markTop !== null ? s.obcMarkVisible : null)} layout={0.62}>
                <StellaCharacter {...s.obcMarkGlyph} handleRef={markRef} size={MARK_SIZE_PX} state={mood} shape="star" ink="aurora" glow followPointer paused={!windowFocused} />
              </col>
              {entries.map(renderEntry)}
              <col w="full" {...s.obcIndicator} {...(!indicator.active && !indicator.handoff ? s.obcIndicatorIdle : null)} onLayout={noteRow(INDICATOR_KEY)}>
                <InlineWorkingIndicator active={indicator.active} handoff={indicator.handoff} />
              </col>
              <col w="full" {...s.obcTail} />
            </col>
          </col>
        </col>

        <col w="full" {...sFullShellLayout.composerWrap}>
          <OnboardingPromptComposer onSendText={handleSendText} disabled={exiting} />
        </col>
      </col>
    </col>
  );
}
