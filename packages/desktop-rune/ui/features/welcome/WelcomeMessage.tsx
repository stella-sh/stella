import { memo, useContext, useEffect, useState } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { WelcomeLayoutContext } from "@/features/welcome/welcome-room";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { MEET_STELLA_GUIDE_TITLE, type WelcomeMark } from "@stella/contracts/welcome-message";
import type { StarterTap } from "@stella/contracts/telemetry/anonymous-counts";
import { welcomeTextHere } from "@/features/welcome/welcome-text";
import { openMeetStellaGuide } from "@/features/welcome/open-meet-stella-guide";
import { useAwaitingFirstAnswer } from "@/features/welcome/first-run";
import { sendStarter } from "@/features/welcome/send-starter";
import { MEET_STELLA_WELCOME_RESTING_VIEW_PATH, MEET_STELLA_WELCOME_VIEW_PATH } from "@stella/contracts/meet-stella-welcome-view";
import { useMeetStellaWelcomeSource } from "@/features/welcome/meet-stella-guide-source";
import { InlineFixedView } from "../../views/InlineView";
import { platformCapabilities } from "@/platform/capabilities";
import { useT } from "@/shared/i18n";
import { Markdown } from "../../chat/Markdown";
import { FilePillButton } from "../../chat/FilePills";
import { ConnectPlanChoices } from "../connect-plan/ConnectPlanChoices";
import { Icons } from "../../kit";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";

const LegalDialogView = lazyScreen(() => import("../../global/legal/LegalDialog"), (module) => module.LegalDialog);

type LegalDocument = "terms" | "privacy";

function useStarterLook() {
  const t = useTokens();
  return derive(t, "welcome-starter", (k) => ({
    fill: mixOklch(k.c.primary, k.dark ? 14 : 9, "transparent"),
    hover: mixOklch(k.c.primary, k.dark ? 22 : 15, "transparent"),
    border: mixOklch(k.c.primary, k.dark ? 40 : 30, "transparent"),
  }));
}

const useNoUserMessageYet = (): boolean => {
  const messages = useContext(ChatMessagesContext);
  return !messages?.some((message) => message.type === "user_message");
};

function StarterRow({ id, label, prompt, starter }: { id: string; label: string; prompt: string; starter: StarterTap }) {
  const tokens = useTokens();
  const look = useStarterLook();
  return (
    <row
      id={id}
      role="button"
      focusable
      label={label}
      w="full"
      maxW={420}
      align="center"
      gap={10}
      px={12}
      py={9}
      radius={radius.lg}
      fill={look.fill}
      border={look.border}
      hoverFill={look.hover}
      focusFill={look.hover}
      cursor="pointer"
      pressScale={0.98}
      onPress={() => sendStarter(prompt, starter)}
    >
      <text grow={1} minW={0} size={fontSize.base} lineHeight={18} color={tokens.c.textStrong}>
        {label}
      </text>
      <icon svg={Icons.stella.ArrowUp.body} name={Icons.stella.ArrowUp.name} view={Icons.stella.ArrowUp.view} size={15} color={tokens.c.primary} />
    </row>
  );
}

function LegalLine() {
  const t = useT();
  const tokens = useTokens();
  const [open, setOpen] = useState<LegalDocument | null>(null);
  const ready = useLazyReady(open !== null, LegalDialogView);
  const parts = t("onboarding.legalFooter").split(/\{(\w+)\}/);
  const links: Record<string, string> = { terms: t("onboarding.termsOfService"), privacy: t("onboarding.privacyPolicy") };
  return (
    <>
      {open !== null && ready ? <LegalDialogView document={open} onOpenChange={(next) => {
            if (!next) setOpen(null);
          }} /> : null}
      <text
        id="welcome-legal"
        w="full"
        mt={2}
        size={fontSize.xs}
        lineHeight={16}
        color={tokens.c.textWeaker}
        spans={parts.map((part, index) =>
          index % 2 === 0 || !links[part]
            ? { t: index % 2 === 0 ? part : `{${part}}` }
            : { t: links[part]!, href: part, c: tokens.c.textWeak, u: tokens.c.textWeak },
        )}
        onLink={(href) => setOpen(href as LegalDocument)}
      />
    </>
  );
}

function InlineGuide({ resting }: { resting: boolean }) {
  const source = useMeetStellaWelcomeSource(resting);
  return (
    <col w="full" mt={10}>
      <InlineFixedView filePath={resting ? MEET_STELLA_WELCOME_RESTING_VIEW_PATH : MEET_STELLA_WELCOME_VIEW_PATH} title={MEET_STELLA_GUIDE_TITLE} source={source} />
    </col>
  );
}

function DefaultWelcome() {
  const t = useT();
  const noUserMessageYet = useNoUserMessageYet();
  const { isAuthenticated } = useAuthState();
  const { compact, onLayout } = useContext(WelcomeLayoutContext);
  const desktop = !platformCapabilities.webChat;
  const inline = desktop && !compact && Boolean(globalThis.stella?.views);
  const guest = platformCapabilities.localFiles && !isAuthenticated && !isSelfHostedServer();
  const text = desktop ? [t("app.chat.welcome.intro"), t(guest ? "app.chat.welcome.start" : "app.chat.welcome.ask")].join("\n\n") : welcomeTextHere(null);
  const legal = platformCapabilities.localFiles && noUserMessageYet;
  return (
    <col w="full" gap={0} id="welcome-message" onLayout={compact ? undefined : onLayout}>
      <Markdown text={text} cacheKey="welcome" hideHorizontalRules />
      {inline ? (
        <InlineGuide resting={!noUserMessageYet} />
      ) : (
        <row wrap gap={6} minW={0} mt={10} mb={legal ? 2 : 6}>
          <FilePillButton kind="canvas" name={t("app.meetStella.meetStella")} title={t("app.meetStella.meetStella")} onOpen={openMeetStellaGuide} />
        </row>
      )}
      {legal ? <LegalLine /> : null}
    </col>
  );
}

export const WelcomeMessage = memo(function WelcomeMessage({ mark, conversationId = null }: { mark?: WelcomeMark | null; conversationId?: string | null }) {
  const noUserMessageYet = useNoUserMessageYet();
  const awaiting = useAwaitingFirstAnswer();
  const [recovered, setRecovered] = useState<WelcomeMark["guide"]>();
  const findTask = !mark?.guide && awaiting && noUserMessageYet && conversationId?.startsWith("local_");
  useEffect(() => {
    if (!findTask) return;
    let active = true;
    void window.desktop?.system?.getInstallGuide?.().then((task) => {
      if (active && task) setRecovered(task);
    }).catch(() => {});
    return () => { active = false; };
  }, [findTask]);
  const guide = mark?.guide ?? recovered;
  const { onLayout } = useContext(WelcomeLayoutContext);
  if (!guide) return <DefaultWelcome />;
  return (
    <col w="full" gap={0} id="welcome-message" onLayout={onLayout}>
      <Markdown text={welcomeTextHere({ version: mark?.version ?? 1, guide })} cacheKey={`welcome:${guide.id}`} hideHorizontalRules />
      <col w="full" gap={8} mt={12} mb={4}>
        {noUserMessageYet && !guide.shared ? <StarterRow id="welcome-guide-starter" label={guide.prompt} prompt={guide.prompt} starter={guide.app ? "app" : "guide"} /> : null}
        {guide.needsTopModel ? (
          <ConnectPlanChoices conversationId={conversationId} {...(guide.recommended ? { recommended: guide.recommended } : {})} continueAfter={false} />
        ) : null}
      </col>
      {platformCapabilities.localFiles && noUserMessageYet ? <LegalLine /> : null}
    </col>
  );
});
