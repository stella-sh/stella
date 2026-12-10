import { safeguardNoticeText, useSafeguardCard } from "@/features/chat/safeguard-card";
import { useT } from "@/shared/i18n";
import { Button, Icons } from "../../kit";
import { useTokens } from "../../theme";
import { META_TEXT, ScheduleCard } from "./ScheduleCard";

export function SafeguardChatCard({ conversationId, replying }: { conversationId: string | null | undefined; replying: boolean }) {
  const tokens = useTokens();
  const card = useSafeguardCard(conversationId);
  const t = useT();
  if (!card || !conversationId || replying) return null;
  const { notice, pending } = card;
  const text = safeguardNoticeText(notice, t);
  const working = pending !== undefined;
  return (
    <ScheduleCard icon={Icons.stella.AlertCircle} iconColor={tokens.colors.warning} headline={text.title} wrap label={text.title}>
      <text {...META_TEXT} color={tokens.c.textWeak}>
        {card.problem ?? text.description}
      </text>
      <row wrap align="center" gap={8} rowGap={8} mt={8}>
        <Button variant="primary" size="sm" disabled={working && pending !== "remove"} busy={pending === "remove"} onPress={() => card.choose("remove")}>{text.remove}</Button>
        {notice.switchTo ? <Button size="sm" disabled={working && pending !== "switch"} busy={pending === "switch"} onPress={() => card.choose("switch")}>{text.switchTo}</Button> : null}
        {notice.clear ? <Button size="sm" disabled={working && pending !== "clear"} busy={pending === "clear"} onPress={() => card.choose("clear")}>{text.clear}</Button> : null}
      </row>
    </ScheduleCard>
  );
}
