import { ConfirmDialog } from "../../../kit";
import { useSocialInbox } from "../social-source";
import { BrowseChannelsDialog } from "./BrowseChannelsDialog";
import { ChannelDialog } from "./ChannelDialog";
import { CreateTeamDialog } from "./CreateTeamDialog";
import { InviteDialog } from "./InviteDialog";
import { MembersDialog } from "./MembersDialog";
import { NewGroupDialog } from "./NewGroupDialog";
import { TeamSettingsDialog } from "./TeamSettingsDialog";
import { provideMessagesLinks } from "../messages-links";
import { canModerate, removeMessageAsAdmin } from "./moderation";
import { teamAdmin, useTeamAdmin, type TeamAdminTarget } from "./team-admin";

provideMessagesLinks({
  teamAdmin: (target) => teamAdmin.open(target as TeamAdminTarget),
  canModerate,
  removeMessage: removeMessageAsAdmin,
});

/** Every team and group dialog, mounted once beside the Messages surface. */
export function TeamDialogs() {
  const { target, confirm } = useTeamAdmin();
  return (
    <>
      {target ? <TargetDialog target={target} /> : null}
      {confirm ? <ConfirmDialog id={confirm.id} open onOpenChange={(open) => !open && teamAdmin.closeConfirm()} title={confirm.title} body={confirm.body} confirmLabel={confirm.confirmLabel} onConfirm={confirm.run} /> : null}
    </>
  );
}

function TargetDialog({ target }: { target: TeamAdminTarget }) {
  const inbox = useSocialInbox();
  switch (target.kind) {
    case "create":
      return <CreateTeamDialog mode="create" />;
    case "join":
      return <CreateTeamDialog mode="join" code={target.code} />;
    case "newGroup":
      return <NewGroupDialog />;
    case "members":
      return <MembersDialog conversationId={target.conversationId} />;
  }
  const team = inbox?.communities.find((c) => c.id === target.communityId);
  if (!team) return null;
  switch (target.kind) {
    case "settings":
      return <TeamSettingsDialog team={team} tab={target.tab ?? "general"} />;
    case "browse":
      return <BrowseChannelsDialog team={team} />;
    case "channel":
      return <ChannelDialog team={team} conversationId={target.conversationId} />;
    case "invite":
      return <InviteDialog team={team} focus="link" />;
    case "addPeople":
      return <InviteDialog team={team} focus="people" />;
  }
}