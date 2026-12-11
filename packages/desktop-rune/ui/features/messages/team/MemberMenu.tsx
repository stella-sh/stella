import { useState } from "react";
import type { SocialMember, SocialRole } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { DropdownMenu, IconButton, Icons, MenuItem, MenuSeparator, showToast } from "../../../kit";
import { MessagesIcons } from "../icons";
import { messageDialogs } from "../MessageDialogs";
import { messagesNav } from "../messages-nav";
import { handleBesideName } from "../person-name";
import { socialCall } from "../social-source";
import { teamAdmin } from "./team-admin";

const REVEAL = { dur: 0.12 } as const;
const RANK: Record<SocialRole, number> = { member: 0, admin: 1, owner: 2 };

export type MemberScope =
  | { kind: "team"; communityId: string; teamName: string; myRole: SocialRole }
  | { kind: "group"; conversationId: string; groupName: string; myRole: SocialRole };

/** What the viewer can do to one person in a team or group: message them, change their role, remove or ban them. */
export function MemberMenu({ member, scope, onChanged }: { member: SocialMember; scope: MemberScope; onChanged: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (member.relation === "self") return null;
  const canMessage = member.canMessage ?? member.relation !== "blocked";
  const team = scope.kind === "team" ? scope : null;
  const canSetRole = team !== null && team.myRole === "owner" && member.role !== "owner";
  const canRemove = scope.kind === "team" ? RANK[scope.myRole] >= RANK.admin && RANK[member.role] < RANK[scope.myRole] : scope.myRole === "owner";
  const beside = handleBesideName(member);
  const shown = beside ? `${member.name} (${beside})` : member.name;
  const first = beside ? shown : (member.name.split(" ")[0] ?? member.name);
  const message = async () => {
    const { conversationId } = await socialCall("social.openDm", { personId: member.id });
    teamAdmin.close();
    messagesNav.select(conversationId);
  };
  const setRole = (role: "admin" | "member") => {
    if (!team) return;
    void socialCall("social.setRole", { communityId: team.communityId, personId: member.id, role }).then(onChanged, () => {
      showToast(t("messages.failed"));
      onChanged();
    });
  };
  const remove = () => {
    if (scope.kind === "team") {
      teamAdmin.confirm({
        id: "messages-team-kick",
        title: t("messages.team.kick.title", { name: shown }),
        body: t("messages.team.kick.body", { name: first, team: scope.teamName }),
        confirmLabel: t("messages.team.kick.confirm"),
        run: async () => {
          await socialCall("social.kick", { communityId: scope.communityId, personId: member.id });
          onChanged();
        },
      });
    } else {
      teamAdmin.confirm({
        id: "messages-group-remove",
        title: t("messages.team.groupRemove.title", { name: shown }),
        body: t("messages.team.groupRemove.body", { name: first, group: scope.groupName }),
        confirmLabel: t("messages.team.groupRemove.confirm"),
        run: async () => {
          await socialCall("social.removeMember", { conversationId: scope.conversationId, personId: member.id });
          onChanged();
        },
      });
    }
  };
  const ban = () => {
    if (!team) return;
    teamAdmin.confirm({
      id: "messages-team-ban",
      title: t("messages.team.ban.title", { name: shown }),
      body: t("messages.team.ban.body", { name: first, team: team.teamName }),
      confirmLabel: t("messages.team.ban.confirm"),
      run: async () => {
        await socialCall("social.kick", { communityId: team.communityId, personId: member.id, ban: true });
        onChanged();
      },
    });
  };
  return (
    <DropdownMenu
      id={`messages-member-menu-${member.handle}`}
      open={open}
      onOpenChange={setOpen}
      align="end"
      minW={200}
      trigger={({ id, open: shown, toggle }) => (
        <box hoverOpacity={shown ? undefined : [0, 1]} opacity={shown ? 1 : undefined} motion={REVEAL}>
          <IconButton id={id} icon={Icons.stella.MoreHorizontal} label={t("messages.team.memberActions", { name: member.name })} title={t("messages.team.memberActions", { name: member.name })} size="sm" expanded={shown} active={shown} onPress={toggle} />
        </box>
      )}
    >
      {canMessage ? (
        <MenuItem id={`messages-member-message-${member.handle}`} icon={Icons.stella.MessageSquare} onSelect={() => void message()}>
          {t("messages.team.message", { name: first })}
        </MenuItem>
      ) : null}
      <MenuItem id={`messages-member-report-${member.handle}`} icon={MessagesIcons.Flag} onSelect={() => messageDialogs.open({ kind: "report", target: { kind: "person", personId: member.id }, personId: member.id, name: shown })}>
        {t("messages.team.report", { name: first })}
      </MenuItem>
      {canSetRole ? (
        member.role === "admin" ? (
          <MenuItem id={`messages-member-demote-${member.handle}`} icon={Icons.stella.User} onSelect={() => setRole("member")}>
            {t("messages.team.removeAdmin")}
          </MenuItem>
        ) : (
          <MenuItem id={`messages-member-promote-${member.handle}`} icon={Icons.stella.KeyRound} onSelect={() => setRole("admin")}>
            {t("messages.team.makeAdmin")}
          </MenuItem>
        )
      ) : null}
      {canRemove ? (
        <>
          <MenuSeparator />
          <MenuItem id={`messages-member-remove-${member.handle}`} icon={Icons.stella.LogOut} destructive onSelect={remove}>
            {scope.kind === "team" ? t("messages.team.removeFromTeam") : t("messages.team.removeFromGroup")}
          </MenuItem>
          {team ? (
            <MenuItem id={`messages-member-ban-${member.handle}`} icon={MessagesIcons.Ban} destructive onSelect={ban}>
              {t("messages.team.banFromTeam")}
            </MenuItem>
          ) : null}
        </>
      ) : null}
    </DropdownMenu>
  );
}