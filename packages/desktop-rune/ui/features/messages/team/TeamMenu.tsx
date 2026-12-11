import { useState } from "react";
import type { SocialCommunity, SocialNotify } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { DropdownMenu, IconButton, Icons, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator, showToast, type IconButtonSize } from "../../../kit";
import { MessagesIcons } from "../icons";
import { messageDialogs } from "../MessageDialogs";
import { socialCall } from "../social-source";
import { isTeamAdmin, stepOutOfTeam, teamAdmin } from "./team-admin";

/** The team's own menu: invite, browse and make channels, notifications, settings, leave or delete. */
export function TeamMenuButton({ team, size = "sm", icon = "more" }: { team: SocialCommunity; size?: IconButtonSize; icon?: "more" | "chevron" }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const admin = isTeamAdmin(team);
  const setNotify = (notify: SocialNotify) => void socialCall("social.setNotify", { communityId: team.id, notify }).catch(() => showToast(t("messages.failed")));
  const leave = () =>
    teamAdmin.confirm({
      id: "messages-team-leave",
      title: t("messages.team.leave.title", { team: team.name }),
      body: team.role === "owner" ? t("messages.team.leave.ownerBody") : t("messages.team.leave.body"),
      confirmLabel: t("messages.team.leave.confirm"),
      run: async () => {
        await socialCall("social.leaveCommunity", { communityId: team.id });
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
        stepOutOfTeam(team);
      },
    });
  return (
    <DropdownMenu
      id={`messages-team-menu-${team.id}`}
      open={open}
      onOpenChange={setOpen}
      align="end"
      minW={220}
      trigger={({ id, open: shown, toggle }) => (
        <IconButton id={id} icon={icon === "chevron" ? Icons.stella.ChevronDown : Icons.stella.MoreHorizontal} label={t("messages.team.menu.label", { team: team.name })} title={t("messages.team.menu.label", { team: team.name })} size={size} expanded={shown} active={shown} onPress={toggle} />
      )}
    >
      {admin ? (
        <MenuItem id="messages-team-menu-invite" icon={MessagesIcons.UserPlus} onSelect={() => teamAdmin.open({ kind: "invite", communityId: team.id })}>
          {t("messages.team.menu.invite")}
        </MenuItem>
      ) : null}
      <MenuItem id="messages-team-menu-browse" icon={MessagesIcons.Compass} onSelect={() => teamAdmin.open({ kind: "browse", communityId: team.id })}>
        {t("messages.list.browseChannels")}
      </MenuItem>
      {admin ? (
        <MenuItem id="messages-team-menu-create-channel" icon={Icons.stella.Plus} onSelect={() => teamAdmin.open({ kind: "channel", communityId: team.id })}>
          {t("messages.team.channel.createTitle")}
        </MenuItem>
      ) : null}
      <MenuItem id="messages-team-menu-members" icon={MessagesIcons.Users} onSelect={() => teamAdmin.open({ kind: "settings", communityId: team.id, tab: "members" })}>
        {t("messages.team.settings.tabs.members")}
      </MenuItem>
      <MenuSeparator />
      <MenuLabel>{t("messages.team.settings.notifications")}</MenuLabel>
      {(["all", "mentions", "none"] as const).map((level) => (
        <MenuRadioItem key={level} id={`messages-team-menu-notify-${level}`} checked={team.notify === level} onSelect={() => setNotify(level)}>
          {t(`messages.team.notify.${level}`)}
        </MenuRadioItem>
      ))}
      <MenuSeparator />
      <MenuItem id="messages-team-menu-settings" icon={Icons.stella.Settings} onSelect={() => teamAdmin.open({ kind: "settings", communityId: team.id })}>
        {t("messages.team.menu.settings")}
      </MenuItem>
      {team.role !== "owner" ? (
        <MenuItem id="messages-team-menu-report" icon={MessagesIcons.Flag} onSelect={() => messageDialogs.open({ kind: "report", target: { kind: "community", communityId: team.id }, name: team.name })}>
          {t("messages.team.menu.report")}
        </MenuItem>
      ) : null}
      <MenuItem id="messages-team-menu-leave" icon={Icons.stella.LogOut} destructive onSelect={leave}>
        {t("messages.team.leave.row")}
      </MenuItem>
      {team.role === "owner" ? (
        <MenuItem id="messages-team-menu-delete" icon={Icons.stella.Trash2} destructive onSelect={remove}>
          {t("messages.team.delete.row")}
        </MenuItem>
      ) : null}
    </DropdownMenu>
  );
}