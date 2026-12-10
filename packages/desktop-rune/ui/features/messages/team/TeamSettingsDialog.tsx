import { useMemo, useState } from "react";
import type { SocialCommunity, SocialConversation, SocialInvite, SocialNotify } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, IconButton, Icons, Segmented, Tabs, TextField } from "../../../kit";
import { radius, useTokens } from "../../../theme";
import { ChannelGlyph, TeamAvatar } from "../PersonAvatar";
import { socialCall, useActionClientId, useSocialInbox } from "../social-source";
import { isTeamAdmin, stepOutOfTeam, teamAdmin, type TeamSettingsTab } from "./team-admin";
import { useBans, useBrowseChannels, useInvites, useMembers } from "./team-data";
import { isGeneralChannel } from "./BrowseChannelsDialog";
import { InviteOptions, inviteArgs, inviteIsLive, useInviteText, type ExpiryChoice, type UsesChoice } from "./InviteDialog";
import { MemberMenu } from "./MemberMenu";
import { PictureEditor } from "./TeamPicture";
import { BODY, EmptyLine, ErrorLine, FieldLabel, Hairline, META, NAME, PersonRow, RoleBadge, SearchField, SectionLabel, matchesPerson, useAction, useCardFill, useRowHover } from "./team-ui";

const BODY_H = 440;
const REVEAL = { dur: 0.12 } as const;

/** A team's settings: its name and your notifications, channels, members and roles, and invite links. */
export function TeamSettingsDialog({ team, tab }: { team: SocialCommunity; tab: TeamSettingsTab }) {
  const t = useT();
  const admin = isTeamAdmin(team);
  const tabs = useMemo(
    () =>
      [
        { value: "general" as const, label: t("messages.team.settings.tabs.general") },
        ...(admin ? [{ value: "channels" as const, label: t("messages.team.settings.tabs.channels") }] : []),
        { value: "members" as const, label: t("messages.team.settings.tabs.members") },
        ...(admin ? [{ value: "invites" as const, label: t("messages.team.settings.tabs.invites") }] : []),
      ] satisfies Array<{ value: TeamSettingsTab; label: string }>,
    [admin, t],
  );
  const current = tabs.some((x) => x.value === tab) ? tab : "general";
  const select = (next: TeamSettingsTab) => teamAdmin.open({ kind: "settings", communityId: team.id, tab: next });
  return (
    <Dialog id="messages-team-settings" open onOpenChange={(open) => !open && teamAdmin.close()} size="lg" fit label={t("messages.team.settings.title", { team: team.name })}>
      <DialogHeader>
        <row grow={1} shrink minW={0} gap={12} align="center">
          <TeamAvatar id={team.id} name={team.name} src={team.iconUrl} size={32} />
          <DialogTitle>{team.name}</DialogTitle>
        </row>
        <DialogCloseButton id="messages-team-settings-close" />
      </DialogHeader>
      <row w="full" px={24} pb={14}>
        <Tabs id="messages-team-settings-tabs" value={current} onValueChange={select} items={tabs} large label={t("messages.team.settings.title", { team: team.name })} />
      </row>
      <Hairline />
      <col w="full" h={BODY_H} minH={0}>
        {current === "general" ? <GeneralTab team={team} /> : null}
        {current === "channels" ? <ChannelsTab team={team} /> : null}
        {current === "members" ? <MembersTab team={team} /> : null}
        {current === "invites" ? <InvitesTab team={team} /> : null}
      </col>
    </Dialog>
  );
}

function GeneralTab({ team }: { team: SocialCommunity }) {
  const t = useT();
  const tk = useTokens();
  const admin = isTeamAdmin(team);
  const [name, setName] = useState(team.name);
  const { busy, error, run } = useAction();
  const trimmed = name.trim();
  const rename = () => {
    if (!trimmed || trimmed === team.name || busy) return;
    void run("rename", () => socialCall("social.updateCommunity", { communityId: team.id, name: trimmed }));
  };
  const setNotify = (notify: SocialNotify) => void run("notify", () => socialCall("social.setNotify", { communityId: team.id, notify }));
  const leave = () =>
    teamAdmin.confirm({
      id: "messages-team-leave",
      title: t("messages.team.leave.title", { team: team.name }),
      body: team.role === "owner" ? t("messages.team.leave.ownerBody") : t("messages.team.leave.body"),
      confirmLabel: t("messages.team.leave.confirm"),
      run: async () => {
        await socialCall("social.leaveCommunity", { communityId: team.id });
        teamAdmin.close();
        stepOutOfTeam(team);
      },
    });
  const remove = () =>
    teamAdmin.confirm({
      id: "messages-team-delete",
      title: t("messages.team.delete.title", { team: team.name }),
      body: t("messages.team.delete.body"),
      confirmLabel: t("messages.team.delete.confirm"),
      run: async () => {
        await socialCall("social.deleteCommunity", { communityId: team.id });
        teamAdmin.close();
        stepOutOfTeam(team);
      },
    });
  return (
    <col w="full" grow={1} minH={0} scrollY px={24} py={20} gap={22}>
      <col w="full" gap={8}>
        <FieldLabel>{t("messages.team.settings.name")}</FieldLabel>
        {admin ? (
          <row w="full" gap={8} align="center">
            <box pr={8}>
              <PictureEditor id="messages-team-settings-picture" owner={{ kind: "team", communityId: team.id, name: team.name }} seed={team.id} src={team.iconUrl} size={36} />
            </box>
            <col grow={1} minW={0}>
              <TextField id="messages-team-settings-name" value={name} label={t("messages.team.settings.name")} hideLabel maxLength={SOCIAL_LIMITS.titleMaxChars} onValueChange={setName} onSubmit={rename} />
            </col>
            <Button id="messages-team-settings-rename" size="md" disabled={!trimmed || trimmed === team.name} busy={busy === "rename"} onPress={rename}>
              {t("messages.team.save")}
            </Button>
          </row>
        ) : (
          <text {...NAME} color={tk.c.textBase}>
            {team.name}
          </text>
        )}
      </col>
      <col w="full" gap={8}>
        <FieldLabel>{t("messages.team.settings.notifications")}</FieldLabel>
        <Segmented
          id="messages-team-settings-notify"
          value={team.notify}
          onValueChange={setNotify}
          label={t("messages.team.settings.notifications")}
          items={[
            { value: "all", label: t("messages.team.notify.all") },
            { value: "mentions", label: t("messages.team.notify.mentions") },
            { value: "none", label: t("messages.team.notify.none") },
          ]}
        />
      </col>
      <ErrorLine error={error} />
      <Hairline />
      <DangerRow id="messages-team-settings-leave" title={t("messages.team.leave.row")} body={team.role === "owner" ? t("messages.team.leave.ownerBody") : t("messages.team.leave.body")} action={t("messages.team.leave.confirm")} onPress={leave} />
      {team.role === "owner" ? <DangerRow id="messages-team-settings-delete" title={t("messages.team.delete.row")} body={t("messages.team.delete.body")} action={t("messages.team.delete.confirm")} onPress={remove} /> : null}
    </col>
  );
}

function DangerRow({ id, title, body, action, onPress }: { id: string; title: string; body: string; action: string; onPress: () => void }) {
  const tk = useTokens();
  return (
    <row w="full" gap={16} align="center">
      <col grow={1} shrink minW={0} gap={2}>
        <text {...NAME} color={tk.c.textStrong}>
          {title}
        </text>
        <text {...BODY} color={tk.c.textWeak}>
          {body}
        </text>
      </col>
      <Button id={id} variant="danger" size="md" onPress={onPress}>
        {action}
      </Button>
    </row>
  );
}

function ChannelsTab({ team }: { team: SocialCommunity }) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const channels = useBrowseChannels(team.id);
  const all = channels.data ?? [];
  return (
    <col w="full" grow={1} minH={0}>
      <row w="full" px={24} pt={16} pb={8} align="center" justify="between">
        <text {...BODY} color={tk.c.textWeak}>
          {channels.data ? tPlural("messages.team.settings.channelCount", all.length, { count: all.length, max: SOCIAL_LIMITS.communityMaxChannels }) : ""}
        </text>
        <Button id="messages-team-settings-new-channel" size="sm" icon={Icons.stella.Plus} disabled={all.length >= SOCIAL_LIMITS.communityMaxChannels} onPress={() => teamAdmin.open({ kind: "channel", communityId: team.id, back: { kind: "settings", communityId: team.id, tab: "channels" } })}>
          {t("messages.team.channel.createShort")}
        </Button>
      </row>
      <col w="full" grow={1} minH={0} scrollY px={14} pb={16} gap={1}>
        {all.map((channel) => (
          <ChannelAdminRow key={channel.id} team={team} channel={channel} general={isGeneralChannel(channel, all)} />
        ))}
      </col>
      <ErrorLine error={channels.error} />
    </col>
  );
}

function ChannelAdminRow({ team, channel, general }: { team: SocialCommunity; channel: SocialConversation; general: boolean }) {
  const t = useT();
  const tk = useTokens();
  const hover = useRowHover();
  const edit = () => teamAdmin.open({ kind: "channel", communityId: team.id, conversationId: channel.id, back: { kind: "settings", communityId: team.id, tab: "channels" } });
  return (
    <row id={`messages-team-settings-channel-${channel.title}`} role="button" focusable label={`#${channel.title}`} w="full" minH={52} px={10} py={6} gap={12} align="center" radius={radius.lg} hover={hover} hoverGroup onPress={edit}>
      <ChannelGlyph size={16} isPrivate={channel.private} color={tk.c.textWeak} />
      <col grow={1} shrink minW={0}>
        <row gap={8} align="center">
          <text {...NAME} color={tk.c.textStrong} nowrap truncate shrink minW={0}>
            {channel.title}
          </text>
          {general ? (
            <text {...META} color={tk.c.textWeaker} nowrap>
              {t("messages.team.browse.everyone")}
            </text>
          ) : channel.private ? (
            <text {...META} color={tk.c.textWeaker} nowrap>
              {t("messages.team.channel.privateTag")}
            </text>
          ) : null}
        </row>
        {channel.topic ? (
          <text {...BODY} color={tk.c.textWeak} nowrap truncate>
            {channel.topic}
          </text>
        ) : null}
      </col>
      <box hoverOpacity={[0, 1]} motion={REVEAL}>
        <IconButton id={`messages-team-settings-channel-edit-${channel.title}`} icon={Icons.stella.Pencil} label={t("messages.team.channel.editTitle", { name: channel.title })} title={t("messages.team.channel.edit")} size="sm" onPress={edit} />
      </box>
    </row>
  );
}

function MembersTab({ team }: { team: SocialCommunity }) {
  const t = useT();
  const tPlural = useTPlural();
  const inbox = useSocialInbox();
  const admin = isTeamAdmin(team);
  const [revision, setRevision] = useState(0);
  const members = useMembers({ communityId: team.id }, revision);
  const bans = useBans(team.id, admin, revision);
  const [query, setQuery] = useState("");
  const { busy, error, run } = useAction();
  const list = members.data ?? [];
  const order = { owner: 0, admin: 1, member: 2 } as const;
  const shown = useMemo(() => list.filter((m) => matchesPerson(m, query)).sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name)), [list, query]);
  const changed = () => setRevision((n) => n + 1);
  const unban = (personId: string) =>
    void run(personId, async () => {
      await socialCall("social.unban", { communityId: team.id, personId });
      changed();
    });
  const scope = { kind: "team" as const, communityId: team.id, teamName: team.name, myRole: team.role };
  return (
    <col w="full" grow={1} minH={0}>
      <row w="full" px={24} pt={16} pb={8} gap={10} align="center">
        <col grow={1} minW={0}>
          <SearchField id="messages-team-settings-members-search" value={query} onValueChange={setQuery} placeholder={t("messages.team.searchMembers")} />
        </col>
        {admin ? (
          <Button id="messages-team-settings-add-people" size="md" icon={Icons.stella.Plus} onPress={() => teamAdmin.open({ kind: "addPeople", communityId: team.id, back: { kind: "settings", communityId: team.id, tab: "members" } })}>
            {t("messages.team.addPeople")}
          </Button>
        ) : null}
      </row>
      <col w="full" grow={1} minH={0} scrollY px={14} pb={16} gap={1}>
        <row px={10}>
          <SectionLabel>{members.data ? tPlural("messages.members", list.length, { count: list.length }) : t("messages.team.loading")}</SectionLabel>
        </row>
        {shown.map((member) => (
          <PersonRow
            key={member.id}
            id={`messages-team-member-${member.handle}`}
            person={member}
            badge={<RoleBadge role={member.role} />}
            note={member.id === inbox?.me?.id ? t("messages.team.youHandle", { handle: member.handle }) : undefined}
            trailing={<MemberMenu member={member} scope={scope} onChanged={changed} />}
          />
        ))}
        {members.data && shown.length === 0 ? <EmptyLine>{t("messages.team.noMatches")}</EmptyLine> : null}
        {admin && bans.data && bans.data.length > 0 ? (
          <>
            <row px={10} pt={10}>
              <SectionLabel>{t("messages.team.banned")}</SectionLabel>
            </row>
            {bans.data.map((person) => (
              <PersonRow
                key={person.id}
                id={`messages-team-banned-${person.handle}`}
                person={person}
                trailing={
                  <Button id={`messages-team-unban-${person.handle}`} size="sm" busy={busy === person.id} onPress={() => unban(person.id)}>
                    {t("messages.team.unban")}
                  </Button>
                }
              />
            ))}
          </>
        ) : null}
      </col>
      <row w="full" px={24}>
        <ErrorLine error={error ?? members.error} />
      </row>
    </col>
  );
}

function InvitesTab({ team }: { team: SocialCommunity }) {
  const t = useT();
  const card = useCardFill();
  const invites = useInvites(team.id, true);
  const [made, setMade] = useState<SocialInvite[]>([]);
  const [revoked, setRevoked] = useState<ReadonlySet<string>>(new Set());
  const [expiry, setExpiry] = useState<ExpiryChoice>("7d");
  const [uses, setUses] = useState<UsesChoice>("none");
  const { busy, error, run } = useAction();
  const creating = useActionClientId();
  const list = [...made, ...(invites.data ?? []).filter((i) => !made.some((m) => m.code === i.code))].filter((i) => !revoked.has(i.code) && inviteIsLive(i));
  const make = () =>
    void run("make", async () => {
      const invite = await creating.once((clientId) => socialCall("social.createInvite", { communityId: team.id, ...inviteArgs(expiry, uses), clientId }));
      setMade((prev) => [invite, ...prev]);
    });
  const revoke = (code: string) =>
    teamAdmin.confirm({
      id: "messages-team-invite-revoke",
      title: t("messages.team.invites.revokeTitle"),
      body: t("messages.team.invites.revokeBody"),
      confirmLabel: t("messages.team.invites.revoke"),
      run: async () => {
        await socialCall("social.revokeInvite", { communityId: team.id, code });
        setRevoked((prev) => new Set(prev).add(code));
      },
    });
  return (
    <col w="full" grow={1} minH={0}>
      <col w="full" px={24} pt={16} pb={12} gap={10}>
        <InviteOptions id="messages-team-settings-invite" expiry={expiry} uses={uses} onExpiry={setExpiry} onUses={setUses} />
        <row w="full" justify="end">
          <Button id="messages-team-settings-invite-new" variant="primary" size="md" icon={Icons.stella.Link} busy={busy === "make"} onPress={make}>
            {t("messages.team.invite.newLink")}
          </Button>
        </row>
        <ErrorLine error={error ?? invites.error} />
      </col>
      <Hairline />
      <col w="full" grow={1} minH={0} scrollY px={14} py={10} gap={4}>
        <row px={10}>
          <SectionLabel>{t("messages.team.invites.active")}</SectionLabel>
        </row>
        {invites.data && list.length === 0 ? <EmptyLine>{t("messages.team.invites.none")}</EmptyLine> : null}
        {list.map((invite) => (
          <InviteRow key={invite.code} invite={invite} card={card} onRevoke={() => revoke(invite.code)} />
        ))}
      </col>
    </col>
  );
}

function InviteRow({ invite, card, onRevoke }: { invite: SocialInvite; card: string; onRevoke: () => void }) {
  const t = useT();
  const tk = useTokens();
  const describe = useInviteText();
  const [copied, setCopied] = useState(false);
  return (
    <row id={`messages-team-invite-row-${invite.code}`} w="full" minH={52} px={12} py={8} gap={10} align="center" radius={radius.lg} fill={card}>
      <col grow={1} shrink minW={0} gap={1}>
        <text {...NAME} weight={500} color={tk.c.textStrong} nowrap truncate selectable>
          {invite.url.replace(/^https?:\/\//u, "")}
        </text>
        <text {...BODY} color={tk.c.textWeak} nowrap truncate>
          {describe(invite)}
        </text>
      </col>
      <IconButton
        id={`messages-team-invite-copy-${invite.code}`}
        icon={copied ? Icons.stella.Check : Icons.stella.Copy}
        label={t("messages.team.copyLink")}
        title={copied ? t("messages.team.copied") : t("messages.team.copyLink")}
        size="sm"
        onPress={() =>
          void copyTextToClipboard(invite.url).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          })
        }
      />
      <IconButton id={`messages-team-invite-revoke-${invite.code}`} icon={Icons.stella.Trash2} label={t("messages.team.invites.revoke")} title={t("messages.team.invites.revoke")} size="sm" onPress={onRevoke} />
    </row>
  );
}
