import { memo, useContext, useState } from "react";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { MEET_STELLA_GUIDE_TITLE, type WelcomeMark } from "@stella/contracts/welcome-message";
import type { StarterTap } from "@stella/contracts/telemetry/anonymous-counts";
import { welcomeTextHere } from "@/features/welcome/welcome-text";
import { openMeetStellaGuide } from "@/features/welcome/open-meet-stella-guide";
import { FIRST_MOVES, sendStarter, useShowFirstMoves } from "@/features/welcome/first-moves";
import { platformCapabilities } from "@/platform/capabilities";
import { useT } from "@/shared/i18n";
import { Markdown } from "../../chat/Markdown";
import { FilePillButton } from "../../chat/FilePills";
import { ConnectPlanChoices } from "../connect-plan/ConnectPlanChoices";
import { Icon, Icons, type IconData } from "../../kit";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";

const LegalDialogView = lazyScreen(() => import("../../global/legal/LegalDialog"), (module) => module.LegalDialog);

type LegalDocument = "terms" | "privacy";

function useStarterLook() {
  const t = useTokens();
  return derive(t, "welcome-starter", (k) => ({
    fill: mixOklch(k.c.foreground, k.dark ? 6 : 4, "transparent"),
    hover: mixOklch(k.c.foreground, k.dark ? 11 : 8, "transparent"),
    border: mixOklch(k.c.foreground, k.dark ? 12 : 10, "transparent"),
  }));
}

const useNoUserMessageYet = (): boolean => {
  const messages = useContext(ChatMessagesContext);
  return !messages?.some((message) => message.type === "user_message");
};

function StarterRow({ id, label, prompt, starter, icon }: { id: string; label: string; prompt: string; starter: StarterTap; icon?: IconData }) {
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
      {icon ? <Icon icon={icon} size={15} strokeWidth={1.75} color={tokens.c.textBase} /> : null}
      <text grow={1} minW={0} size={fontSize.base} lineHeight={18} color={tokens.c.textStrong}>
        {label}
      </text>
      <icon svg={Icons.stella.ArrowUp.body} name={Icons.stella.ArrowUp.name} view={Icons.stella.ArrowUp.view} size={15} color={tokens.c.textWeak} />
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

function FirstMoves() {
  const t = useT();
  useShowFirstMoves(true);
  return (
    <col id="welcome-first-moves" w="full" gap={8} mt={12}>
      {FIRST_MOVES.map((move) => (
        <StarterRow key={move.id} id={`welcome-first-move-${move.id}`} label={t(`app.chat.starters.${move.id}.label`)} prompt={t(`app.chat.starters.${move.id}.prompt`)} starter={move.id} icon={move.icon} />
      ))}
    </col>
  );
}

function DefaultWelcome() {
  const t = useT();
  const noUserMessageYet = useNoUserMessageYet();
  const firstMoves = platformCapabilities.localFiles && noUserMessageYet;
  const text = platformCapabilities.webChat
    ? welcomeTextHere(null)
    : [t("app.chat.welcome.intro"), t(firstMoves ? "app.chat.welcome.pick" : "app.chat.welcome.ask")].join("\n\n");
  return (
    <col w="full" gap={0} id="welcome-message">
      <Markdown text={text} cacheKey={firstMoves ? "welcome:first-moves" : "welcome"} hideHorizontalRules />
      {firstMoves ? <FirstMoves /> : null}
      <row wrap gap={6} minW={0} mt={firstMoves ? 12 : 10} mb={firstMoves ? 2 : 6}>
        <FilePillButton kind="canvas" name={MEET_STELLA_GUIDE_TITLE} title={MEET_STELLA_GUIDE_TITLE} onOpen={openMeetStellaGuide} />
      </row>
      {firstMoves ? <LegalLine /> : null}
    </col>
  );
}

export const WelcomeMessage = memo(function WelcomeMessage({ mark, conversationId = null }: { mark?: WelcomeMark | null; conversationId?: string | null }) {
  const guide = mark?.guide;
  const noUserMessageYet = useNoUserMessageYet();
  if (!guide) return <DefaultWelcome />;
  return (
    <col w="full" gap={0} id="welcome-message">
      <Markdown text={welcomeTextHere(mark)} cacheKey={`welcome:${guide.id}`} hideHorizontalRules />
      <col w="full" gap={8} mt={12} mb={4}>
        {guide.needsTopModel ? (
          <ConnectPlanChoices conversationId={conversationId} {...(guide.recommended ? { recommended: guide.recommended } : {})} continueAfter={false} />
        ) : null}
        {noUserMessageYet ? <StarterRow id="welcome-guide-starter" label={guide.prompt} prompt={guide.prompt} starter={guide.app ? "app" : "guide"} /> : null}
      </col>
    </col>
  );
});
