import { useMemo, useState } from "react";
import type { SocialCommunity, SocialConversation } from "@stella/contracts/backend/social";
import { useT, useLocale } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, Icons } from "../../../kit";
import { fontSize, radius, useTokens } from "../../../theme";
import { ChannelGlyph, TeamAvatar } from "../PersonAvatar";
import { messagesNav } from "../messages-nav";
import { socialCall } from "../social-source";
import { shortTime } from "../time";
import { isTeamAdmin, leaveChannel, teamAdmin } from "./team-admin";
import { useBrowseChannels } from "./team-data";
import { BODY, EmptyLine, ErrorLine, META, NAME, SearchField, useAction, useRowHover } from "./team-ui";

/** The team's everyone-channel is its oldest live channel: made with the team, and replaced by the next oldest if deleted. */
const REVEAL = { dur: 0.12 } as const;

export const isGeneralChannel = (channel: SocialConversation, all: SocialConversation[]) => all[0]?.id === channel.id;

/** Every channel of a team the viewer may see: join, open or leave them. */
export function BrowseChannelsDialog({ team }: { team: SocialCommunity }) {
  const t = useT();
  const tk = useTokens();
  const [revision, setRevision] = useState(0);
  const channels = useBrowseChannels(team.id, revision);
  const [query, setQuery] = useState("");
  const { busy, error, run } = useAction();
  const admin = isTeamAdmin(team);
  const all = channels.data ?? [];
  const shown = useMemo(() => {
    const q = query.trim().replace(/^#/u, "").toLowerCase();
    return all.filter((c) => !q || c.title.includes(q) || c.topic.toLowerCase().includes(q));
  }, [all, query]);
  const open = (channel: SocialConversation) => {
    teamAdmin.close();
    messagesNav.select(channel.id);
  };
  const join = (channel: SocialConversation) =>
    void run(channel.id, async () => {
      await socialCall("social.joinChannel", { conversationId: channel.id });
      open(channel);
    });
  const leave = (channel: SocialConversation) =>
    void run(channel.id, async () => {
      await leaveChannel(team, channel.id);
      setRevision((n) => n + 1);
    });
  return (
    <Dialog id="messages-team-browse" open onOpenChange={(next) => !next && teamAdmin.close()} size="md" fit label={t("messages.team.browse.title")}>
      <DialogHeader>
        <row grow={1} shrink minW={0} gap={10} align="center">
          <TeamAvatar id={team.id} name={team.name} src={team.iconUrl} size={28} />
          <DialogTitle>{t("messages.team.browse.title")}</DialogTitle>
        </row>
        <row gap={4} align="center" shrink={false}>
          {admin ? (
            <Button id="messages-team-browse-create" size="sm" icon={Icons.stella.Plus} onPress={() => teamAdmin.open({ kind: "channel", communityId: team.id, back: { kind: "browse", communityId: team.id } })}>
              {t("messages.team.channel.createShort")}
            </Button>
          ) : null}
          <DialogCloseButton id="messages-team-browse-close" />
        </row>
      </DialogHeader>
      <col w="full" px={24} pb={8} gap={10}>
        <SearchField id="messages-team-browse-search" value={query} onValueChange={setQuery} placeholder={t("messages.team.browse.search")} autoFocus />
        <ErrorLine error={error ?? channels.error} />
      </col>
      <col w="full" h={380} scrollY px={14} pb={16} gap={1}>
        {!channels.data ? null : shown.length === 0 ? (
          <EmptyLine>{all.length === 0 ? t("messages.team.browse.none") : t("messages.team.noMatches")}</EmptyLine>
        ) : (
          shown.map((channel) => <ChannelBrowseRow key={channel.id} channel={channel} general={isGeneralChannel(channel, all)} busy={busy === channel.id} onOpen={() => (channel.joined ? open(channel) : join(channel))} onJoin={() => join(channel)} onLeave={() => leave(channel)} />)
        )}
      </col>
      {channels.loading && !channels.data ? (
        <row w="full" pb={16} justify="center">
          <text {...BODY} color={tk.c.textWeak}>
            {t("messages.team.loading")}
          </text>
        </row>
      ) : null}
    </Dialog>
  );
}

function ChannelBrowseRow({ channel, general, busy, onOpen, onJoin, onLeave }: { channel: SocialConversation; general: boolean; busy: boolean; onOpen: () => void; onJoin: () => void; onLeave: () => void }) {
  const locale = useLocale();
  const t = useT();
  const tk = useTokens();
  const hover = useRowHover();
  const detail = channel.topic || (channel.last ? t("messages.team.browse.lastActive", { when: shortTime(channel.last.at, locale) }) : t("messages.team.browse.quiet"));
  return (
    <row id={`messages-team-browse-row-${channel.title}`} role="button" focusable label={`#${channel.title}`} w="full" minH={56} px={10} py={8} gap={12} align="center" radius={radius.lg} hover={hover} hoverGroup focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }} onPress={onOpen}>
      <ChannelGlyph size={16} isPrivate={channel.private} color={tk.c.textWeak} />
      <col grow={1} shrink minW={0} gap={1}>
        <row w="full" gap={8} align="center">
          <text {...NAME} weight={600} color={tk.c.textStrong} shrink minW={0} nowrap truncate>
            {channel.title}
          </text>
          {channel.joined ? (
            <row gap={3} align="center" shrink={false}>
              <text {...META} color={tk.c.textWeaker} size={fontSize.xs} nowrap>
                {general ? t("messages.team.browse.everyone") : t("messages.team.browse.joined")}
              </text>
            </row>
          ) : null}
        </row>
        <text {...BODY} color={tk.c.textWeak} nowrap truncate>
          {detail}
        </text>
      </col>
      {general ? null : channel.joined ? (
        <box hoverOpacity={busy ? undefined : [0, 1]} opacity={busy ? 1 : undefined} motion={REVEAL}>
          <Button id={`messages-team-browse-leave-${channel.title}`} size="sm" busy={busy} onPress={onLeave}>
            {t("messages.team.browse.leave")}
          </Button>
        </box>
      ) : (
        <Button id={`messages-team-browse-join-${channel.title}`} size="sm" variant="secondary" busy={busy} onPress={onJoin}>
          {t("messages.team.browse.join")}
        </Button>
      )}
    </row>
  );
}