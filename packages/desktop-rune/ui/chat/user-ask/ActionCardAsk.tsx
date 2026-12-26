import { useComposerCardWidth } from "../ComposerCardColumn";
import { memo, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  ACTION_CARD_CHOICES,
  ACTION_CARD_QUESTION_ID,
  actionCardAlwaysLabel,
  actionCardOutcomeOf,
  actionCardScopes,
  formatMoney,
  type ActionApprovalCard,
  type ActionCard,
  type ActionCardRecord,
  type PaymentCard,
  type SendCard,
  type TakeoverCard,
} from "@stella/contracts/action-cards";
import type { UserAsk } from "@stella/contracts/user-ask";
import { useT } from "@/shared/i18n";
import { serverNow } from "@stella/contracts/server-clock";
import { answerUserAsk, recordUserAskAnswer } from "@/features/user-ask/user-ask-store";
import { sidebarSections } from "@/features/workspace-display/sidebar-sections";
import { Button, DropdownMenu, Icon, Icons, MenuRadioItem, type IconData } from "../../kit";
import { APP_TRACKING, derive, fontSize, mixOklch, radius, useTokens } from "../../theme";
import { rune } from "../engine";
import { CHAT_GLIDE } from "../glide";
import { NARROW_W, AskTextArea, USER_ASK_UNARMED_OPACITY, UserAskError, UserAskFrame, useUserAskArmed, useUserAskLook } from "./UserAskCard";

type Scope = "once" | "task" | "always";

export const useActionCardLook = () => {
  const t = useTokens();
  return derive(t, "action-card", (k) => ({
    inset: mixOklch(k.c.foreground, k.dark ? 6 : 4, "transparent"),
    rule: mixOklch(k.c.foreground, 9, "transparent"),
    shot: mixOklch(k.c.foreground, 12, "transparent"),
  }));
};

export const cardIcon = (card: ActionCard): IconData =>
  card.type === "payment" ? Icons.stella.CreditCard : card.type === "send" ? (card.channel === "email" ? Icons.stella.Mail : Icons.stella.MessageSquare) : card.type === "takeover" ? Icons.stella.Monitor : Icons.stella.KeyRound;

const useNow = (until: number | undefined): number => {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    if (until === undefined || now >= until) return;
    const timer = setTimeout(() => setNow(serverNow()), Math.min(30_000, Math.max(250, until - now)));
    return () => clearTimeout(timer);
  }, [now, until]);
  return now;
};

const minutesLeft = (ms: number): string => {
  const minutes = Math.ceil(ms / 60_000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
};

function Eyebrow({ card, ask }: { card: ActionCard; ask: UserAsk }) {
  const tokens = useTokens();
  const look = useUserAskLook();
  const where =
    card.type === "payment"
      ? [card.merchant, card.site].filter(Boolean).join(" · ")
      : card.type === "send"
        ? [card.app, card.account].filter(Boolean).join(" · ")
        : card.type === "action"
          ? [card.app, card.account].filter(Boolean).join(" · ") || ask.agentLabel || ""
          : card.site;
  return (
    <row align="center" gap={10} minW={0}>
      <box w={28} h={28} radius={radius.lg} fill={look.iconFill} center shrink={false}>
        <Icon icon={cardIcon(card)} size={15} color={tokens.c.textStrong} />
      </box>
      <text size={fontSize.base} weight={500} lineHeight={fontSize.base * 1.45} tracking={APP_TRACKING} color={tokens.c.textWeak} truncate nowrap minW={0} shrink>
        {where}
      </text>
    </row>
  );
}

function Title({ children }: { children: string }) {
  const tokens = useTokens();
  return (
    <text size={fontSize.xl} weight={600} lineHeight={fontSize.xl * 1.35} tracking={-0.17} color={tokens.c.textStrong} role="heading" selectable>
      {children}
    </text>
  );
}

function Row({ label, value, strong, muted }: { label: string; value: string; strong?: boolean; muted?: boolean }) {
  const tokens = useTokens();
  return (
    <row w="full" align="start" gap={12} minW={0}>
      <text grow={1} w={0} minW={0} size={strong ? fontSize.lg : fontSize.md} weight={strong ? 600 : 400} lineHeight={(strong ? fontSize.lg : fontSize.md) * 1.45} color={muted ? tokens.c.textWeak : tokens.c.textStrong} selectable>
        {label}
      </text>
      <text shrink={false} size={strong ? fontSize.lg : fontSize.md} weight={strong ? 600 : 400} lineHeight={(strong ? fontSize.lg : fontSize.md) * 1.45} color={muted ? tokens.c.textWeak : tokens.c.textStrong} features="'tnum' 1" selectable>
        {value}
      </text>
    </row>
  );
}

function Divider() {
  const look = useActionCardLook();
  return <box w="full" h={1} fill={look.rule} my={2} />;
}

export function PaymentBody({ card }: { card: PaymentCard }) {
  const t = useT();
  const money = (amount: number) => formatMoney(amount, card.currency);
  return (
    <col w="full" gap={6}>
      {card.items.map((item, index) => (
        <col key={`item:${index}`} w="full" gap={0}>
          <Row label={`${item.quantity ? `${item.quantity} × ` : ""}${item.name}`} value={item.amount === undefined ? "" : money(item.amount)} />
          {item.detail ? <PaymentDetail>{item.detail}</PaymentDetail> : null}
        </col>
      ))}
      {card.items.length > 0 ? <Divider /> : null}
      {card.lines.map((line, index) => (
        <Row key={`line:${index}`} label={line.label} value={money(line.amount)} muted />
      ))}
      <Row label={t("actionCards.payment.total")} value={money(card.total)} strong />
      {card.payWith || card.shipTo ? <Divider /> : null}
      {card.payWith ? <Row label={t("actionCards.payment.payWith")} value={card.payWith} muted /> : null}
      {card.shipTo ? <Row label={t("actionCards.payment.shipTo")} value={card.shipTo} muted /> : null}
    </col>
  );
}

function PaymentDetail({ children }: { children: ReactNode }) {
  const tokens = useTokens();
  return (
    <text size={fontSize.base} lineHeight={fontSize.base * 1.4} color={tokens.c.textWeak} selectable>
      {children}
    </text>
  );
}

const BODY_LINES = 8;
const BODY_LINE_H = fontSize.md * 1.55;
const BODY_FADE = { top: { size: 14, linear: true }, bottom: { size: 30, linear: true } } as const;
/** What an open card needs of the window's height besides its message: the rest of the card, the composer and the top bar. */
const AROUND_BODY = 460;

function SendBodyText({ children }: { children: string }) {
  const tokens = useTokens();
  return (
    <text size={fontSize.md} lineHeight={BODY_LINE_H} color={tokens.c.textStrong} selectable>
      {children}
    </text>
  );
}

/**
 * A long message shows its first lines until asked for all of it, then as much as fits the window and scrolls. The whole
 * text is laid out either way and only the box around it grows, so what sits below moves with its edge.
 */
function FoldingSendBody({ body }: { body: string }) {
  const t = useT();
  const tokens = useTokens();
  const scrollId = `send-body-${useId()}`;
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState<number | null>(null);
  const folded = BODY_LINES * BODY_LINE_H;
  const long = height === null ? body.split("\n").length > BODY_LINES || body.length > 520 : height > folded + 0.5;
  const toggle = () => {
    if (open) void rune().scroll.to(scrollId, 0, { animate: true });
    setOpen(!open);
  };
  return (
    <>
      <col id={scrollId} w="full" shrink={false} maxH={open ? Math.max(folded, window.innerHeight - AROUND_BODY) : folded} scrollY motion={CHAT_GLIDE} scrollFade={BODY_FADE}>
        <col w="full" shrink={false} onSize={(r) => setHeight(r.h)}>
          <SendBodyText>{body}</SendBodyText>
        </col>
      </col>
      {long ? (
        <row mt={4} role="button" focusable expanded={open} cursor="pointer" align="center" gap={4} onPress={toggle}>
          <text size={fontSize.base} weight={500} color={tokens.c.textWeak}>
            {open ? t("actionCards.send.showLess") : t("actionCards.send.showAll")}
          </text>
          <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={13} color={tokens.c.textWeak} />
        </row>
      ) : null}
    </>
  );
}

export function SendBody({ card, full = false }: { card: SendCard; full?: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const look = useActionCardLook();
  const head = (label: string, value: string) => (
    <row w="full" gap={8} minW={0} align="start">
      <text w={56} shrink={false} size={fontSize.base} lineHeight={fontSize.base * 1.5} color={tokens.c.textWeak}>
        {label}
      </text>
      <text grow={1} w={0} minW={0} size={fontSize.base} lineHeight={fontSize.base * 1.5} color={tokens.c.textStrong} selectable>
        {value}
      </text>
    </row>
  );
  return (
    <col w="full" gap={4} py={12} px={14} radius={radius["2xl"]} fill={look.inset}>
      {card.to.length > 0 ? head(t("actionCards.send.to"), card.to.join(", ")) : null}
      {card.cc.length > 0 ? head(t("actionCards.send.cc"), card.cc.join(", ")) : null}
      {card.subject ? head(t("actionCards.send.subject"), card.subject) : null}
      {card.to.length > 0 || card.subject ? <box h={6} /> : null}
      {full ? <SendBodyText>{card.body}</SendBodyText> : <FoldingSendBody body={card.body} />}
      {card.attachments.length > 0 ? (
        <row mt={8} gap={6} wrap>
          {card.attachments.map((name) => (
            <row key={name} align="center" gap={5} py={4} px={8} radius={radius.md} fill={look.rule}>
              <Icon icon={Icons.stella.Paperclip} size={12} color={tokens.c.textWeak} />
              <text size={fontSize.sm} color={tokens.c.textStrong} nowrap>
                {name}
              </text>
            </row>
          ))}
        </row>
      ) : null}
    </col>
  );
}

export function ActionBody({ card }: { card: ActionApprovalCard }) {
  const tokens = useTokens();
  const look = useActionCardLook();
  return (
    <col w="full" gap={8}>
      {card.summary ? (
        <text size={fontSize.md} lineHeight={fontSize.md * 1.5} color={tokens.c.textBase} selectable>
          {card.summary}
        </text>
      ) : null}
      {card.details ? (
        <col w="full" py={10} px={12} radius={radius.xl} fill={look.inset}>
          <text size={fontSize.base} lineHeight={fontSize.base * 1.55} color={tokens.c.textStrong} selectable>
            {card.details}
          </text>
        </col>
      ) : null}
      {card.warning ? (
        <row align="center" gap={6}>
          <Icon icon={Icons.stella.AlertCircle} size={14} color={tokens.c.textStrong} />
          <text size={fontSize.base} weight={500} color={tokens.c.textStrong}>
            {card.warning}
          </text>
        </row>
      ) : null}
    </col>
  );
}

export function TakeoverShot({ card, maxH = 260 }: { card: TakeoverCard; maxH?: number }) {
  const look = useActionCardLook();
  if (!card.image) return null;
  return (
    <box w="full" h={maxH} radius={radius["2xl"]} border={look.shot} clip={radius["2xl"]} fill={look.inset} center>
      <image src={card.image} w="full" h={maxH} fit="contain" />
    </box>
  );
}

/** "Just this once" is the default; the broader scopes sit behind this quiet menu, and only where the card allows them. */
function ScopeMenu({ card, scope, onScope, busy }: { card: SendCard | ActionApprovalCard; scope: Scope; onScope: (scope: Scope) => void; busy: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const [open, setOpen] = useState(false);
  const scopes = actionCardScopes(card);
  if (scopes.length === 0) return null;
  const always = actionCardAlwaysLabel(card);
  const label = scope === "task" ? t("actionCards.scope.task") : scope === "always" ? t("actionCards.scope.always") : t("actionCards.scope.once");
  const pick = (next: Scope) => {
    onScope(next);
    setOpen(false);
  };
  return (
    <DropdownMenu
      id="action-card-scope"
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="start"
      minW={220}
      trigger={({ id, open: shown, toggle }) => (
        <row id={id} role="button" label={t("actionCards.scope.label")} focusable expanded={shown} disabled={busy} cursor="pointer" align="center" gap={4} py={4} px={6} ml={-6} radius={radius.md} hoverFill={tokens.c.selectFill} onPress={toggle}>
          <text size={fontSize.base} color={tokens.c.textWeak} nowrap>
            {label}
          </text>
          <Icon icon={Icons.stella.ChevronDown} size={13} color={tokens.c.textMuted} />
        </row>
      )}
    >
      <MenuRadioItem checked={scope === "once"} onSelect={() => pick("once")}>
        {t("actionCards.scope.once")}
      </MenuRadioItem>
      {scopes.includes("task") ? (
        <MenuRadioItem checked={scope === "task"} onSelect={() => pick("task")}>
          {t("actionCards.scope.taskLong")}
        </MenuRadioItem>
      ) : null}
      {scopes.includes("always") && always ? (
        <MenuRadioItem checked={scope === "always"} onSelect={() => pick("always")}>
          {always}
        </MenuRadioItem>
      ) : null}
    </DropdownMenu>
  );
}

const answerChoice = (ask: UserAsk, choiceId: string) =>
  answerUserAsk({ askId: ask.askId, revision: ask.revision, kind: "questions", responses: [{ questionId: ACTION_CARD_QUESTION_ID, kind: "option", choiceId }] });

const answerText = (ask: UserAsk, text: string) =>
  answerUserAsk({ askId: ask.askId, revision: ask.revision, kind: "questions", responses: [{ questionId: ACTION_CARD_QUESTION_ID, kind: "text", text }] });

const localRecord = (ask: UserAsk, card: ActionCard, choiceId: string | undefined, typed?: string): ActionCardRecord => {
  const { outcome, scope } = actionCardOutcomeOf(card, choiceId, Boolean(typed));
  const at = serverNow();
  return {
    id: ask.askId,
    cardId: ask.toolCallId || ask.askId,
    card: card.type === "takeover" ? { ...card, image: undefined } : card,
    outcome,
    ...(scope ? { scope } : {}),
    ...(scope === "always" ? { rule: actionCardAlwaysLabel(card)?.replace(/^Always:?\s*/, "") ?? undefined } : {}),
    ...(typed ? { answer: typed } : {}),
    createdAt: ask.createdAt,
    answeredAt: at,
  };
};

export const ActionCardAsk = memo(function ActionCardAsk({ ask, card }: { ask: UserAsk; card: ActionCard }) {
  const t = useT();
  const tokens = useTokens();
  const armed = useUserAskArmed(ask.askId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>("once");
  const [changing, setChanging] = useState(false);
  const [change, setChange] = useState("");
  const narrow = useComposerCardWidth() < NARROW_W;
  const validUntil = card.type === "payment" ? card.validUntil : undefined;
  const now = useNow(validUntil);
  const expired = validUntil !== undefined && now >= validUntil;

  const submit = async (choiceId: string | null, typed?: string) => {
    if (busy || !armed) return;
    setBusy(choiceId ?? "text");
    setError(null);
    const ok = choiceId ? await answerChoice(ask, choiceId) : await answerText(ask, typed ?? "");
    if (ok) recordUserAskAnswer(ask.conversationId, { id: ask.askId, ...(ask.toolCallId ? { toolCallId: ask.toolCallId } : {}), createdAt: ask.createdAt, defaulted: false, answers: [], card: localRecord(ask, card, choiceId ?? undefined, typed) });
    else setError(t("userAsk.errors.answer"));
    setBusy(null);
  };

  const C = ACTION_CARD_CHOICES;
  const scoped = (base: string) => (scope === "task" ? C.task : scope === "always" ? C.always : base);
  const title = useMemo(() => {
    switch (card.type) {
      case "payment":
        return t("actionCards.payment.title", { amount: formatMoney(card.total, card.currency), merchant: card.merchant });
      case "send": {
        const who = card.to.length === 0 ? "" : card.to.length === 1 ? card.to[0]! : t("actionCards.send.many", { first: card.to[0]!, count: card.to.length - 1 });
        const key = card.channel === "email" ? "email" : card.channel === "post" ? "post" : "message";
        return who ? t(`actionCards.send.title.${key}To`, { who }) : t(`actionCards.send.title.${key}`);
      }
      case "action":
        return card.title.endsWith("?") ? card.title : `${card.title}?`;
      case "takeover":
        return card.instruction;
    }
  }, [card, t]);

  const fade = { opacity: armed ? 1 : USER_ASK_UNARMED_OPACITY, motion: CHAT_GLIDE } as const;
  const primary = (label: string, choice: string, icon?: IconData) => (
    // While a change is being typed, its own button is the one accent.
    <Button variant={changing && change.trim() ? "secondary" : "primary"} icon={icon} busy={busy === choice} disabled={Boolean(busy) && busy !== choice} onPress={() => void submit(choice)}>
      {label}
    </Button>
  );
  const secondary = (label: string, choice: string) => (
    <Button variant="ghost" busy={busy === choice} disabled={Boolean(busy) && busy !== choice} onPress={() => void submit(choice)}>
      {label}
    </Button>
  );

  let body: ReactNode = null;
  let footerLeft: ReactNode = null;
  let actions: ReactNode = null;
  if (card.type === "payment") {
    body = <PaymentBody card={card} />;
    footerLeft = expired ? (
      <text size={fontSize.base} color={tokens.c.textWeak}>{t("actionCards.payment.expired")}</text>
    ) : validUntil !== undefined && validUntil - now < 60 * 60_000 ? (
      <row align="center" gap={5}>
        <Icon icon={Icons.stella.Clock} size={13} color={tokens.c.textMuted} />
        <text size={fontSize.base} color={tokens.c.textWeak} features="'tnum' 1" nowrap>
          {t("actionCards.payment.holds", { time: minutesLeft(validUntil - now) })}
        </text>
      </row>
    ) : null;
    actions = expired ? (
      <>
        {secondary(t("actionCards.payment.cancel"), C.cancel)}
        {primary(t("actionCards.payment.recheck"), C.recheck, Icons.stella.RefreshCw)}
      </>
    ) : (
      <>
        {secondary(t("actionCards.payment.cancel"), C.cancel)}
        {primary(t("actionCards.payment.pay", { amount: formatMoney(card.total, card.currency) }), C.pay)}
      </>
    );
  } else if (card.type === "send") {
    body = <SendBody card={card} />;
    footerLeft = <ScopeMenu card={card} scope={scope} onScope={setScope} busy={Boolean(busy)} />;
    actions = (
      <>
        {secondary(t("actionCards.send.notNow"), C.notNow)}
        {primary(card.channel === "post" ? t("actionCards.send.post") : t("actionCards.send.send"), scoped(C.send))}
      </>
    );
  } else if (card.type === "action") {
    body = <ActionBody card={card} />;
    footerLeft = <ScopeMenu card={card} scope={scope} onScope={setScope} busy={Boolean(busy)} />;
    actions = (
      <>
        {secondary(t("actionCards.action.deny"), C.deny)}
        {primary(t("actionCards.action.allow"), scoped(C.once))}
      </>
    );
  } else {
    body = <TakeoverShot card={card} />;
    const here = !ask.relayed;
    // Take over opens the very tab the task left in Stella's browser; a page in the user's own browser is already in front of them there.
    const canTakeOver = here && card.browser !== "external";
    const takeOver = () => sidebarSections.openLocation("browser", null);
    footerLeft = here ? null : (
      <text size={fontSize.base} color={tokens.c.textWeak}>{t("actionCards.takeover.elsewhere")}</text>
    );
    actions = (
      <>
        {secondary(t("actionCards.takeover.skip"), C.skip)}
        {canTakeOver ? (
          <Button variant="secondary" disabled={Boolean(busy)} onPress={takeOver}>
            {t("actionCards.takeover.takeOver")}
          </Button>
        ) : null}
        {primary(t("actionCards.takeover.done"), C.done, Icons.stella.Check)}
      </>
    );
  }

  return (
    <UserAskFrame label={title} gap={12}>
      <Eyebrow card={card} ask={ask} />
      <Title>{title}</Title>
      {body}
      {error ? <UserAskError>{error}</UserAskError> : null}
      {changing && card.type !== "takeover" ? (
        <row w="full" align="end" gap={8} py={4} px={10} radius={radius.xl} fill={tokens.c.selectFill}>
          <AskTextArea autoFocus value={change} placeholder={t("actionCards.change.placeholder")} disabled={Boolean(busy)} onChange={setChange} onEnter={() => change.trim() && void submit(null, change.trim())} onFocus={() => undefined} />
          <Button variant="primary" size="sm" disabled={!change.trim()} busy={busy === "text"} onPress={() => void submit(null, change.trim())}>
            {t("actionCards.change.send")}
          </Button>
        </row>
      ) : null}
      <row w="full" align="center" gap={10} rowGap={10} wrap={narrow} minH={34} {...fade}>
        <row grow={1} w={narrow ? "full" : 0} minW={0} align="center" gap={10}>
          {footerLeft}
        </row>
        <row align="center" justify="end" gap={8} shrink={false} w={narrow ? "full" : undefined}>
          {card.type === "send" || card.type === "action" ? (
            changing ? null : (
              <Button variant="ghost" disabled={Boolean(busy)} onPress={() => setChanging(true)}>
                {t("actionCards.change.open")}
              </Button>
            )
          ) : null}
          {actions}
        </row>
      </row>
    </UserAskFrame>
  );
});