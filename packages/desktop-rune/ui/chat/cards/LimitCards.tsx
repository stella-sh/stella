import { useSafeguardCard } from "@/features/chat/safeguard-card";
import { Button, Icons } from "../../kit";
import { useTokens } from "../../theme";
import { META_TEXT, ScheduleCard } from "./ScheduleCard";

export function SafeguardChatCard({ conversationId, replying }: { conversationId: string | null | undefined; replying: boolean }) {
  const tokens = useTokens();
  const card = useSafeguardCard(conversationId);
  if (!card || !conversationId || replying) return null;
  const { notice, pending } = card;
  const working = pending !== undefined;
  return (
    <ScheduleCard icon={Icons.stella.AlertCircle} iconColor={tokens.colors.warning} headline={notice.title} wrap label={notice.title}>
      <text {...META_TEXT} color={tokens.c.textWeak}>
        {card.problem ?? notice.description}
      </text>
      <row wrap align="center" gap={8} rowGap={8} mt={8}>
        <Button variant="primary" size="sm" disabled={working && pending !== "remove"} busy={pending === "remove"} onPress={() => card.choose("remove")}>{notice.remove.label}</Button>
        {notice.switchTo ? <Button size="sm" disabled={working && pending !== "switch"} busy={pending === "switch"} onPress={() => card.choose("switch")}>{notice.switchTo.actionLabel}</Button> : null}
        {notice.clear ? <Button size="sm" disabled={working && pending !== "clear"} busy={pending === "clear"} onPress={() => card.choose("clear")}>{notice.clear.label}</Button> : null}
      </row>
    </ScheduleCard>
  );
}
