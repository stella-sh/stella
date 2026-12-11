import { useEffect, useMemo, useState } from "react";
import type { SocialCommunity, SocialConversation, SocialMember, SocialPerson } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, Icons, TextField } from "../../../kit";
import { useTokens } from "../../../theme";
import { ChannelGlyph, GroupAvatar } from "../PersonAvatar";
import { socialCall, useSocialContacts, useSocialInbox } from "../social-source";
import { forgetGroupRole } from "./moderation";
import { findInInbox, isTeamAdmin, leaveChannel, teamAdmin } from "./team-admin";
import { loadTeammates, useMembers } from "./team-data";
import { MemberMenu, type MemberScope } from "./MemberMenu";
import { PictureEditor } from "./TeamPicture";
import { GroupLink } from "./GroupLink";
import { BODY, EmptyLine, ErrorLine, NotAddedLine, FieldLabel, Hairline, PeoplePicker, PersonRow, RoleBadge, SearchField, SectionLabel, matchesPerson, useAction } from "./team-ui";

const LIST_H = 340;

/** Who is in a channel or group, with what the viewer may do there: add people, rename, remove, leave. */
export function MembersDialog({ conversationId }: { conversationId: string }) {
  const inbox = useSocialInbox();
  const found = findInInbox(inbox, conversationId);
  if (!found) return null;
  return <MembersDialogBody conversation={found.conversation} team={found.team} />;
}

function MembersDialogBody({ conversation, team }: { conversation: SocialConversation; team: SocialCommunity | null }) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const inbox = useSocialInbox();
  const meId = inbox?.me?.id;
  const [revision, setRevision] = useState(0);
  const members = useMembers({ conversationId: conversation.id }, revision);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const { busy, error } = useAction();
  const list = members.data ?? [];
  const me = list.find((m) => m.id === meId);
  const isChannel = conversation.kind === "channel";
  const isGroup = conversation.kind === "group";
  const general = isChannel && team?.channels[0]?.id === conversation.id;
  const order = { owner: 0, admin: 1, member: 2 } as const;
  const shown = useMemo(() => list.filter((m) => matchesPerson(m, query)).sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name)), [list, query]);
  const changed = () => {
    forgetGroupRole(conversation.id);
    setRevision((n) => n + 1);
  };
  const scope: MemberScope | null = team
    ? { kind: "team", communityId: team.id, teamName: team.name, myRole: team.role }
    : isGroup
      ? { kind: "group", conversationId: conversation.id, groupName: conversation.title, myRole: me?.role ?? "member" }
      : null;
  const canAdd = conversation.canSend && ((isChannel && conversation.private && !general) || isGroup);
  const title = isChannel ? `#${conversation.title}` : isGroup ? conversation.title : conversation.title;
  const leave = () =>
    teamAdmin.confirm({
      id: isChannel ? "messages-channel-leave" : "messages-group-leave",
      title: isChannel ? t("messages.team.leaveChannel.title", { name: conversation.title }) : t("messages.team.leaveGroup.title", { name: conversation.title }),
      body: isChannel ? (conversation.private ? t("messages.team.leaveChannel.privateBody") : t("messages.team.leaveChannel.body")) : t("messages.team.leaveGroup.body"),
      confirmLabel: isChannel ? t("messages.team.leaveChannel.confirm") : t("messages.team.leaveGroup.confirm"),
      run: async () => {
        if (isChannel) await leaveChannel(team, conversation.id);
        else await socialCall("social.leave", { conversationId: conversation.id });
        forgetGroupRole(conversation.id);
        teamAdmin.close();
      },
    });
  return (
    <Dialog id="messages-members" open onOpenChange={(open) => !open && teamAdmin.close()} size="md" fit label={t("messages.team.members.title", { name: title })}>
      <DialogHeader>
        <row grow={1} shrink minW={0} gap={10} align="center">
          {isChannel ? <ChannelGlyph size={20} isPrivate={conversation.private} color={tk.c.textWeak} /> : isGroup ? <GroupAvatar size={28} src={conversation.avatarUrl} /> : null}
          <DialogTitle>{adding ? t("messages.team.members.addTitle", { name: title }) : isChannel ? conversation.title : title}</DialogTitle>
        </row>
        <DialogCloseButton id="messages-members-close" />
      </DialogHeader>
      {adding ? (
        <AddToConversation conversation={conversation} team={team} existing={list} onDone={() => setAdding(false)} onAdded={changed} />
      ) : (
        <>
          {isGroup && conversation.canSend ? <RenameGroup conversation={conversation} /> : null}
          {isGroup && conversation.canSend && me?.role === "owner" ? <GroupLink conversationId={conversation.id} /> : null}
          {isChannel && conversation.topic ? (
            <text {...BODY} color={tk.c.textWeak} px={24} pb={12} mt={-6} maxLines={3} truncate>
              {conversation.topic}
            </text>
          ) : null}
          <row w="full" px={24} pb={8} gap={10} align="center">
            <col grow={1} minW={0}>
              <SearchField id="messages-members-search" value={query} onValueChange={setQuery} placeholder={t("messages.team.searchMembers")} />
            </col>
            {canAdd ? (
              <Button id="messages-members-add" size="md" icon={Icons.stella.Plus} onPress={() => setAdding(true)}>
                {t("messages.team.addPeople")}
              </Button>
            ) : null}
          </row>
          <col w="full" h={LIST_H} scrollY px={14} pb={8} gap={1}>
            <row px={10}>
              <SectionLabel>{members.data ? (general ? t("messages.team.members.everyone", { count: list.length }) : tPlural("messages.members", list.length, { count: list.length })) : t("messages.team.loading")}</SectionLabel>
            </row>
            {shown.map((member) => (
              <PersonRow
                key={member.id}
                id={`messages-members-${member.handle}`}
                person={member}
                badge={<RoleBadge role={member.role} />}
                note={member.id === meId ? t("messages.team.youHandle", { handle: member.handle }) : undefined}
                trailing={scope ? <MemberMenu member={member} scope={scope} onChanged={changed} /> : undefined}
              />
            ))}
            {members.data && shown.length === 0 ? <EmptyLine>{t("messages.team.noMatches")}</EmptyLine> : null}
          </col>
          <row w="full" px={24}>
            <ErrorLine error={error ?? members.error} />
          </row>
          <Hairline />
          <row w="full" px={24} py={14} gap={8} align="center">
            {(isChannel && !general && conversation.joined) || (isGroup && conversation.canSend) ? (
              <Button id="messages-members-leave" variant="danger" size="md" disabled={busy !== null} onPress={leave}>
                {isChannel ? t("messages.team.leaveChannel.confirm") : t("messages.team.leaveGroup.confirm")}
              </Button>
            ) : null}
            <box grow={1} />
            {isChannel && team && isTeamAdmin(team) ? (
              <Button id="messages-members-edit-channel" size="md" icon={Icons.stella.Pencil} onPress={() => teamAdmin.open({ kind: "channel", communityId: team.id, conversationId: conversation.id, back: { kind: "members", conversationId: conversation.id } })}>
                {t("messages.team.channel.edit")}
              </Button>
            ) : null}
            {team ? (
              <Button id="messages-members-team-settings" size="md" icon={Icons.stella.Settings} onPress={() => teamAdmin.open({ kind: "settings", communityId: team.id, tab: "members" })}>
                {t("messages.team.menu.settings")}
              </Button>
            ) : null}
          </row>
        </>
      )}
    </Dialog>
  );
}

function RenameGroup({ conversation }: { conversation: SocialConversation }) {
  const t = useT();
  const [name, setName] = useState(conversation.title);
  const { busy, error, run } = useAction();
  useEffect(() => setName(conversation.title), [conversation.title]);
  const trimmed = name.trim();
  const save = () => {
    if (!trimmed || trimmed === conversation.title || busy) return;
    void run("rename", () => socialCall("social.updateGroup", { conversationId: conversation.id, title: trimmed }));
  };
  return (
    <col w="full" px={24} pb={14} gap={8}>
      <FieldLabel>{t("messages.team.group.name")}</FieldLabel>
      <row w="full" gap={8} align="center">
        <box pr={8}>
          <PictureEditor id="messages-members-group-picture" owner={{ kind: "group", conversationId: conversation.id, name: conversation.title }} seed={conversation.id} src={conversation.avatarUrl} size={36} />
        </box>
        <col grow={1} minW={0}>
          <TextField id="messages-members-group-name" value={name} label={t("messages.team.group.name")} hideLabel maxLength={SOCIAL_LIMITS.titleMaxChars} onValueChange={setName} onSubmit={save} />
        </col>
        <Button id="messages-members-group-rename" size="md" disabled={!trimmed || trimmed === conversation.title} busy={busy === "rename"} onPress={save}>
          {t("messages.team.save")}
        </Button>
      </row>
      <ErrorLine error={error} />
    </col>
  );
}

function AddToConversation({ conversation, team, existing, onDone, onAdded }: { conversation: SocialConversation; team: SocialCommunity | null; existing: SocialMember[]; onDone: () => void; onAdded: () => void }) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const inbox = useSocialInbox();
  const contacts = useSocialContacts();
  const teamMembers = useMembers(team ? { communityId: team.id } : null);
  const [teammates, setTeammates] = useState<SocialMember[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { busy, error, run } = useAction();
  const communityIds = useMemo(() => (inbox?.communities ?? []).map((c) => c.id), [inbox?.communities]);
  useEffect(() => {
    if (team) return;
    let live = true;
    void loadTeammates(communityIds).then((list) => live && setTeammates(list));
    return () => {
      live = false;
    };
  }, [team, communityIds.join(",")]);
  const inThere = useMemo(() => new Set(existing.map((m) => m.id)), [existing]);
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const people: SocialPerson[] = useMemo(() => {
    if (team) return (teamMembers.data ?? []).filter((m) => !inThere.has(m.id) && m.relation !== "self");
    const seen = new Set<string>();
    const out: SocialPerson[] = [];
    for (const p of [...(contacts?.friends ?? []).filter((f) => f.relation === "friend"), ...(teammates ?? [])]) {
      if (seen.has(p.id) || inThere.has(p.id)) continue;
      seen.add(p.id);
      out.push(p);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [team, teamMembers.data, contacts, teammates, inThere]);
  const room = conversation.kind === "group" ? SOCIAL_LIMITS.groupMaxMembers - existing.length : undefined;
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const add = () =>
    void run("add", async () => {
      const result = await socialCall("social.addMembers", { conversationId: conversation.id, memberIds: [...selected] });
      onAdded();
      if (result.notAdded.length > 0) {
        setLeftOut(result.notAdded.map((id) => people.find((p) => p.id === id)?.name ?? t("messages.someone")));
        setSelected(new Set());
        return;
      }
      onDone();
    });
  const ready = team ? Boolean(teamMembers.data) : Boolean(contacts) && teammates !== null;
  return (
    <>
      <col w="full" h={LIST_H + 60} px={24} pb={8}>
        {ready ? <PeoplePicker id="messages-members-picker" people={people} selected={selected} onToggle={toggle} max={room} empty={team ? t("messages.team.members.allInChannel") : t("messages.team.group.noOneToAdd")} autoFocus /> : null}
      </col>
      <row w="full" px={24}>
        <col w="full" gap={4}>
          <ErrorLine error={error ?? teamMembers.error} />
          <NotAddedLine names={leftOut} />
        </col>
      </row>
      <Hairline />
      <row w="full" px={24} py={14} gap={8} align="center">
        <text {...BODY} color={tk.c.textWeak} grow={1}>
          {selected.size > 0 ? tPlural("messages.team.selected", selected.size, { count: selected.size }) : ""}
        </text>
        <Button id="messages-members-add-back" size="md" disabled={busy !== null} onPress={onDone}>
          {t("messages.team.back")}
        </Button>
        <Button id="messages-members-add-submit" variant="primary" size="md" disabled={selected.size === 0} busy={busy === "add"} onPress={add}>
          {t("messages.team.add")}
        </Button>
      </row>
    </>
  );
}