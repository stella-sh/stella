import { useT } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { useTokens, radius, readablePlaceholder } from "../../../../desktop-rune/ui/theme";
import { GlassSheen } from "../../../../desktop-rune/ui/shell/glass";
import { disabledPrimary, phoneGlass, rt } from "../kit";
import { onboardingGlyph } from "./glyphs";

const FIELD = rt(17, 400, -0.1);

/** "Or just ask me something": whatever is sent here ends the onboarding as the chat's first message. */
/** `text` is held by the screen, so a draft survives the composer stepping aside for a card's field. */
export function OnboardingComposer({ disabled, text, onText, onSend }: { disabled: boolean; text: string; onText: (text: string) => void; onSend: (text: string) => void }) {
  const t = useT();
  const tokens = useTokens();
  const m = phoneGlass(tokens);
  const off = disabledPrimary(tokens);
  const ready = text.trim().length > 0 && !disabled;
  const send = () => {
    const value = text.trim();
    if (!value || disabled) return;
    onText("");
    onSend(value);
  };

  return (
    <row w="full" minH={50} pl={18} pr={9} gap={8} align="center" radius={radius.full} fx={m.fx} fill={m.fill} border={m.border}>
      <GlassSheen radius={radius.full} />
      <input
        id="phone-onboarding-composer"
        grow={1}
        minW={0}
        py={13}
        value={text}
        placeholder={t("mobile.onboarding.composerPlaceholder")}
        placeholderColor={readablePlaceholder(tokens)}
        readOnly={disabled}
        autocorrect
        autocapitalize="sentences"
        {...FIELD}
        color={tokens.c.textStrong}
        caretColor={tokens.c.primary}
        onInput={onText}
        onSubmit={send}
      />
      <box
        id="phone-onboarding-send"
        role="button"
        label={t("mobile.onboarding.send")}
        focusable={ready}
        w={32}
        h={32}
        radius={radius.full}
        center
        shrink={false}
        fill={ready ? tokens.c.primary : off.fill}
        motion={{ dur: 0.2, bounce: 0 }}
        pressScale={0.9}
        onPress={ready ? send : undefined}
      >
        <Icon icon={onboardingGlyph("arrow-up")} size={15} color={ready ? tokens.c.primaryForeground : off.text} />
      </box>
    </row>
  );
}
