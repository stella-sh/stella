import { memo } from "react";
import { formatMoney, type ActionCardRecord as Record_ } from "@stella/contracts/action-cards";
import { useT } from "@/shared/i18n";
import { useActionCardResult } from "@/features/user-ask/card-results-store";
import { Icon, Icons } from "../../kit";
import { fontSize, mixOklch, radius, useTokens, derive } from "../../theme";
import { CardFold } from "../CardFold";
import { ActionBody, cardIcon, PaymentBody, SendBody, TakeoverShot } from "./ActionCardAsk";

const BODY_W = { payment: 360, other: 460 } as const;

const useRecordLook = () => {
  const t = useTokens();
  return derive(t, "action-card-record", (k) => ({
    hover: mixOklch(k.c.chatAssistantBubbleFillTop, 92, k.c.foreground),
    tile: mixOklch(k.c.foreground, 7, "transparent"),
  }));
};

/**
 * An answered card, folded to one line in the chat ("Sent · Email to Ana Ruiz"), with the whole card behind a tap.
 * A later card_result (paid, sent, failed) turns it into the receipt.
 */
export const ActionCardRecordView = memo(function ActionCardRecordView({ record }: { record: Record_ }) {
  const t = useT();
  const tokens = useTokens();
  const look = useRecordLook();
  const result = useActionCardResult(record.cardId) ?? record.result;
  const card = record.card;
  const failed = result?.status === "failed";
  const finished = result && !failed;
  const approved = record.outcome === "approved" || record.outcome === "allowed_by_rule";

  let headline = "";
  let meta = "";
  switch (card.type) {
    case "payment": {
      const amount = formatMoney(card.total, card.currency);
      headline = finished
        ? t("actionCards.record.paid", { amount, merchant: card.merchant })
        : failed
          ? t("actionCards.record.payFailed", { amount, merchant: card.merchant })
          : approved
            ? t("actionCards.record.payApproved", { amount, merchant: card.merchant })
            : record.outcome === "expired"
              ? t("actionCards.record.priceExpired", { amount, merchant: card.merchant })
              : t("actionCards.record.notBought", { amount, merchant: card.merchant });
      meta = [result?.confirmation ? t("actionCards.record.confirmation", { code: result.confirmation }) : "", card.payWith ?? ""].filter(Boolean).join(" · ");
      break;
    }
    case "send": {
      const who = card.to.length === 0 ? card.app : card.to.length === 1 ? card.to[0]! : t("actionCards.send.many", { first: card.to[0]!, count: card.to.length - 1 });
      const what = t(`actionCards.record.channel.${card.channel}`);
      headline = finished
        ? t("actionCards.record.sent", { what, who })
        : failed
          ? t("actionCards.record.sendFailed", { what, who })
          : approved
            ? t("actionCards.record.sendApproved", { what, who })
            : t("actionCards.record.notSent", { what, who });
      meta = card.subject ?? card.body.split("\n")[0]!.slice(0, 90);
      break;
    }
    case "action":
      headline = `${
        record.outcome === "allowed_by_rule" || record.scope === "always" || record.scope === "task"
          ? t("actionCards.record.allowedLonger")
          : approved
            ? t("actionCards.record.allowedOnce")
            : t("actionCards.record.denied")
      } · ${card.title.replace(/\?$/, "")}`;
      meta = failed ? t("actionCards.record.failed") : finished ? t("actionCards.record.done") : [card.app, card.account].filter(Boolean).join(" · ");
      break;
    case "takeover":
      headline = record.outcome === "done" ? t("actionCards.record.handedBack", { site: card.site }) : t("actionCards.record.skipped", { site: card.site });
      meta = card.instruction;
      break;
  }
  const ruleNote =
    record.outcome === "allowed_by_rule" && record.rule
      ? t(record.scope === "task" ? "actionCards.record.byTaskGrant" : "actionCards.record.byRule", { rule: record.rule })
      : record.scope === "always" && record.rule
        ? t("actionCards.record.ruleSaved", { rule: record.rule })
        : record.scope === "task"
          ? t("actionCards.record.forTask")
          : "";
  const note = [ruleNote, record.answer ? `“${record.answer}”` : "", result?.note ?? ""].filter(Boolean).join(" · ");
  const ok = finished || record.outcome === "done" || (approved && card.type === "action" && !failed);
  const glyph = failed ? Icons.stella.AlertCircle : ok ? Icons.stella.Check : cardIcon(card);

  return (
    <CardFold
      id={record.cardId}
      maxW="85%"
      radius={radius["3xl"]}
      body={() => (
        <col w={card.type === "payment" ? BODY_W.payment : BODY_W.other} maxW="100%" pb={14} px={14} gap={8}>
          {card.type === "payment" ? <PaymentBody card={card} /> : card.type === "send" ? <SendBody card={card} full /> : card.type === "action" ? <ActionBody card={card} /> : <TakeoverShot card={card} maxH={180} />}
        </col>
      )}
      header={({ id, open, toggle }) => (
        <row
          id={id}
          role="button"
          focusable
          label={headline}
          expanded={open}
          cursor="pointer"
          align="center"
          gap={10}
          minW={0}
          pt={8}
          pb={9}
          px={14}
          radius={radius["3xl"]}
          hoverFill={look.hover}
          onPress={toggle}
        >
          <box w={28} h={28} radius={radius.lg} fill={look.tile} center shrink={false}>
            <Icon icon={glyph} size={15} color={failed ? tokens.c.danger : tokens.c.textStrong} />
          </box>
          <col minW={0} shrink gap={1}>
            <text size={fontSize.lg} weight={500} lineHeight={fontSize.lg * 1.35} color={tokens.c.textStrong} truncate nowrap minW={0}>
              {headline}
            </text>
            {meta || note ? (
              <text size={fontSize.base} lineHeight={18} color={tokens.c.textWeak} truncate nowrap minW={0} features="'tnum' 1">
                {[meta, note].filter(Boolean).join(" · ")}
              </text>
            ) : null}
          </col>
          <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={14} color={tokens.c.textWeak} />
        </row>
      )}
    >
      {(contents) => (
        <col minW={0} radius={radius["3xl"]} fill={tokens.c.chatAssistantBubbleFillTop} gradient={tokens.gradient.assistantBubble}>
          {contents}
        </col>
      )}
    </CardFold>
  );
});