import { useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { rune } from "@/chat/engine";
import { Button, Dialog } from "@/kit";
import { font, fontSize, look, useTokens } from "@/theme";
import { useT } from "@/shared/i18n";
import { ChatComposerContext } from "@/context/chat-runtime-context";
import { isTyping } from "./typing";

const TITLE = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, font.sansWeight, { lh: 1.5 });
const NOTE = look(fontSize.sm, 500, { lh: 1.45 });
// How long the keyboard stays where it was after the tip opens: the dialog's entrance plus time to see it.
const KEYBOARD_AFTER_MS = 1500;

/**
 * A one-time tip in the Always-on dialog's layout: a live demo, one title, one line, Got it. It opens without taking the
 * keyboard (not modal yet): words typed or pasted as it appears stay in the composer and it steps aside (`onWithdraw`,
 * not seen). After a quiet moment it turns modal and Got it gets the keyboard. Dismissed, it puts the keyboard in the
 * composer: pressed before it turned modal, the engine would give it to the nearest control, and opened with nothing
 * focused, to nothing, so the next words typed were lost.
 */
export function TipDialog({ id, title, body, note, actions, onDismiss, onWithdraw, children }: { id: string; title: string; body: string; note?: string; actions?: ReactNode; onDismiss: () => void; onWithdraw: () => void; children: ReactNode }) {
  const t = useT();
  const tokens = useTokens();
  const gotItId = `${id}-got-it`;
  const [armed, setArmed] = useState(false);
  const focusComposer = useContext(ChatComposerContext)?.requestFocus;
  const dismiss = useCallback(() => {
    onDismiss();
    focusComposer?.();
  }, [focusComposer, onDismiss]);
  useEffect(() => {
    if (armed) return;
    const timer = setTimeout(() => {
      stopListening?.();
      setArmed(true);
    }, KEYBOARD_AFTER_MS);
    const stopListening = globalThis.stella?.on?.("ev", (event) => {
      if (!isTyping(event)) return;
      clearTimeout(timer);
      stopListening?.();
      onWithdraw();
    });
    return () => {
      clearTimeout(timer);
      stopListening?.();
    };
  }, [armed, onWithdraw]);
  useEffect(() => {
    if (armed) void rune().focus(gotItId).catch(() => undefined);
  }, [armed, gotItId]);
  return (
    <Dialog id={`${id}-dialog`} open modal={armed} size="md" fit label={title} onOpenChange={(next) => !next && dismiss()}>
      <col w="full" align="center" pt={24} px={28} pb={24}>
        {children}
        <text {...TITLE} color={tokens.c.textStrong} role="heading" textAlign="center" balance mt={22}>
          {title}
        </text>
        <text {...BODY} color={tokens.c.mutedForeground} textAlign="center" balance maxW={400} mt={8}>
          {body}
        </text>
        {note ? (
          <text id={`${id}-note`} {...NOTE} color={tokens.c.mutedForeground} textAlign="center" balance maxW={400} mt={14}>
            {note}
          </text>
        ) : null}
        {actions ? (
          <row w="full" justify="center" mt={12}>
            {actions}
          </row>
        ) : null}
        <row w="full" mt={note || actions ? 26 : 24}>
          <col grow={1}>
            <Button id={gotItId} variant="primary" size="lg" w="full" onPress={dismiss}>
              {t("common.gotIt")}
            </Button>
          </col>
        </row>
      </col>
    </Dialog>
  );
}