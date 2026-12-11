import { memo, useContext } from "react";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { MEET_STELLA_GUIDE_TITLE, type WelcomeMark } from "@stella/contracts/welcome-message";
import { welcomeTextHere } from "@/features/welcome/welcome-text";
import { openMeetStellaGuide } from "@/features/welcome/open-meet-stella-guide";
import { STELLA_SEND_MESSAGE_EVENT } from "@/shared/lib/stella-send-message";
import { Markdown } from "../../chat/Markdown";
import { FilePillButton } from "../../chat/FilePills";
import { ConnectPlanChoices } from "../connect-plan/ConnectPlanChoices";
import { Icons } from "../../kit";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";

function useStarterLook() {
  const t = useTokens();
  return derive(t, "welcome-starter", (k) => ({
    hover: mixOklch(k.c.foreground, 5, "transparent"),
  }));
}

/** The guide's own request, sent as the user's first message with one tap; gone once they've said anything. */
function GuideStarter({ prompt }: { prompt: string }) {
  const tokens = useTokens();
  const look = useStarterLook();
  const messages = useContext(ChatMessagesContext);
  if (messages?.some((message) => message.type === "user_message")) return null;
  return (
    <row
      id="welcome-guide-starter"
      role="button"
      focusable
      label={prompt}
      w="full"
      maxW={420}
      align="center"
      gap={10}
      px={12}
      py={9}
      radius={radius.lg}
      border={tokens.c.border}
      hoverFill={look.hover}
      focusFill={look.hover}
      cursor="pointer"
      onPress={() => window.dispatchEvent(new CustomEvent(STELLA_SEND_MESSAGE_EVENT, { detail: { text: prompt } }))}
    >
      <text grow={1} minW={0} size={fontSize.base} lineHeight={18} color={tokens.c.textStrong}>
        {prompt}
      </text>
      <icon svg={Icons.stella.ArrowUp.body} name={Icons.stella.ArrowUp.name} view={Icons.stella.ArrowUp.view} size={15} color={tokens.c.textWeak} />
    </row>
  );
}

/**
 * desktop-ui's `WelcomeMessage`: Stella's first message. From a stella.sh
 * guide it names that task, with the plans that suit it and the guide's own
 * request one tap away; otherwise the two-line welcome with the Meet Stella
 * guide under it as a file pill.
 */
export const WelcomeMessage = memo(function WelcomeMessage({ mark, conversationId = null }: { mark?: WelcomeMark | null; conversationId?: string | null }) {
  const guide = mark?.guide;
  return (
    <col w="full" gap={0} id="welcome-message">
      <Markdown text={welcomeTextHere(mark)} cacheKey={guide ? `welcome:${guide.id}` : "welcome"} hideHorizontalRules />
      {guide ? (
        <col w="full" gap={8} mt={12} mb={4}>
          {guide.needsTopModel ? (
            <ConnectPlanChoices conversationId={conversationId} {...(guide.recommended ? { recommended: guide.recommended } : {})} continueAfter={false} />
          ) : null}
          <GuideStarter prompt={guide.prompt} />
        </col>
      ) : (
        <row wrap gap={6} minW={0} mt={10} mb={6}>
          <FilePillButton kind="canvas" name={MEET_STELLA_GUIDE_TITLE} title={MEET_STELLA_GUIDE_TITLE} onOpen={openMeetStellaGuide} />
        </row>
      )}
    </col>
  );
});
