import { memo } from "react";
import type { SocialConversation, SocialInbox, SocialMessage, SocialPerson } from "@stella/contracts/backend/social";
import { useT, useTPlural, useLocale } from "@/shared/i18n";
import { Icon } from "../../../kit";
import { StellaCharacter } from "../../../kit/StellaCharacter";
import { derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../../theme";
import { ChannelGlyph, GroupAvatar, PersonAvatar } from "../PersonAvatar";
import { MessagesIcons } from "../icons";
import { handleBesideName } from "../person-name";
import { attachmentLine, hitTime, markedRuns, snippetAround } from "./hit-text";
import { peoplePlainText } from "../people-text";

const NAME = look(fontSize.sm, 600, { lh: 1.3 });
const META = look(fontSize.xs, 400, { lh: 1.3 });
const BODY = look(fontSize.base, 400, { lh: 1.45 });
const WHERE = look(fontSize.xs, 500, { lh: 1.3 });
const AVATAR = 28;

export const cardLook = (t: Tokens) =>
  derive(t, "messages-search-card", (t) => ({
    hover: mixOklch(t.c.foreground, t.dark ? 6 : 4.5, "transparent"),
    active: mixOklch(t.c.foreground, t.dark ? 10 : 7.5, "transparent"),
    mark: { color: t.c.textStrong, bg: mixOklch(t.c.primary, t.dark ? 38 : 22, "transparent") },
  }));

export type ConversationPlace = { kind: SocialConversation["kind"]; title: string; private: boolean; teamName: string | null; peer: SocialPerson | null };

/** Every conversation the viewer can see, by id: its kind, name and, for a channel, its team. */
export function placesOf(inbox: SocialInbox | undefined): Map<string, ConversationPlace> {
  const places = new Map<string, ConversationPlace>();
  if (!inbox) return places;
  for (const c of inbox.conversations) places.set(c.id, { kind: c.kind, title: c.title, private: c.private, teamName: null, peer: c.peer });
  for (const team of inbox.communities) for (const c of team.channels) places.set(c.id, { kind: c.kind, title: c.title, private: c.private, teamName: team.name, peer: null });
  return places;
}

function WhereLine({ place, fallbackTitle }: { place: ConversationPlace | undefined; fallbackTitle: string }) {
  const t = useT();
  const tk = useTokens();
  const title = place?.kind === "dm" || !place ? t("messages.search.withPerson", { name: place?.title ?? fallbackTitle }) : place.title;
  return (
    <row gap={6} align="center" pl={AVATAR + 10} pb={4} minW={0}>
      {place?.kind === "channel" ? <ChannelGlyph size={11} isPrivate={place.private} color={tk.c.textWeak} /> : <Icon icon={place?.kind === "group" ? MessagesIcons.Users : MessagesIcons.Messages} size={11} color={tk.c.textWeak} />}
      <text {...WHERE} color={tk.c.textWeak} nowrap truncate shrink minW={0}>
        {place?.kind === "channel" && place.teamName ? `${title} · ${place.teamName}` : title}
      </text>
    </row>
  );
}

/** A found or pinned message: who wrote it and when, its text with the search marked, and where it was said. */
export const MessageCard = memo(function MessageCard({
  id,
  message,
  author,
  terms,
  where,
  active,
  meId,
  trailing,
  onPress,
  onHover,
}: {
  id: string;
  message: SocialMessage;
  author: SocialPerson | undefined;
  terms: string[];
  where?: { place: ConversationPlace | undefined; fallbackTitle: string };
  active: boolean;
  meId: string | undefined;
  trailing?: React.ReactNode;
  onPress: () => void;
  onHover?: (inside: boolean) => void;
}) {
  const locale = useLocale();
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const l = cardLook(tk);
  const name = message.authorId && message.authorId === meId ? t("messages.list.you") : (author?.name ?? t("messages.someone"));
  const text = message.deleted ? t("messages.deleted") : message.text.trim() ? snippetAround(peoplePlainText(message.text), terms) : attachmentLine(message, { photo: t("messages.photo"), files: (count) => tPlural("messages.search.attachments", count) });
  const handle = message.authorId && message.authorId === meId ? null : handleBesideName(author);
  const label = `${name}: ${text}`;
  return (
    <col
      id={id}
      role="button"
      label={label}
      selected={active}
      focusable
      w="full"
      px={10}
      pt={9}
      pb={10}
      radius={radius.lg}
      fill={active ? l.active : undefined}
      hover={active ? l.active : l.hover}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }}
      onHover={onHover}
      onPress={onPress}
    >
      {where ? <WhereLine place={where.place} fallbackTitle={where.fallbackTitle} /> : null}
      <row w="full" gap={10} align="start">
        {where?.place?.kind === "group" && !author ? <GroupAvatar size={AVATAR} /> : <PersonAvatar id={author?.id ?? message.authorId ?? "x"} name={author?.name ?? "?"} src={author?.avatarUrl} size={AVATAR} />}
        <col grow={1} minW={0} gap={2}>
          <row w="full" gap={8} align="center">
            <text {...NAME} color={tk.c.textStrong} nowrap truncate shrink minW={0}>
              {name}
            </text>
            {handle ? (
              <text {...META} color={tk.c.textWeak} nowrap shrink={false}>
                {handle}
              </text>
            ) : null}
            {message.via === "stella" ? <StellaCharacter size={11} state="idle" eyeColor={tk.c.surfaceBase} /> : null}
            <text {...META} color={tk.c.textWeaker} nowrap shrink={false} grow={1}>
              {hitTime(message.createdAt, (time) => t("messages.search.today", { time }), locale)}
            </text>
            {trailing}
          </row>
          <text {...BODY} spans={markedRuns(text, message.deleted ? [] : terms, message.deleted ? tk.c.textWeak : tk.c.textBase, l.mark)} maxLines={4} truncate wrapAnywhere />
        </col>
      </row>
    </col>
  );
});