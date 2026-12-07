import type { ReactNode } from "react";
import { Button, Dialog } from "@/kit";
import { font, fontSize, look, useTokens } from "@/theme";
import { useT } from "@/shared/i18n";

const TITLE = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, font.sansWeight, { lh: 1.5 });
const NOTE = look(fontSize.sm, 500, { lh: 1.45 });

/** A one-time tip in the Always-on dialog's layout: a live demo, one title, one line, Got it. */
export function TipDialog({ id, title, body, note, actions, onDismiss, children }: { id: string; title: string; body: string; note?: string; actions?: ReactNode; onDismiss: () => void; children: ReactNode }) {
  const t = useT();
  const tokens = useTokens();
  return (
    <Dialog id={`${id}-dialog`} open size="md" fit label={title} onOpenChange={(next) => !next && onDismiss()}>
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
            <Button id={`${id}-got-it`} variant="primary" size="lg" w="full" autoFocus onPress={onDismiss}>
              {t("common.gotIt")}
            </Button>
          </col>
        </row>
      </col>
    </Dialog>
  );
}