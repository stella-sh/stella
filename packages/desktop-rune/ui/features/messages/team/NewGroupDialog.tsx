import { useEffect, useMemo, useState } from "react";
import type { SocialPerson } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, TextField } from "../../../kit";
import { useTokens } from "../../../theme";
import { messagesNav } from "../messages-nav";
import { socialCall, useActionClientId, useSocialContacts, useSocialInbox } from "../social-source";
import { teamAdmin } from "./team-admin";
import { loadTeammates } from "./team-data";
import type { PreparedPicture } from "../profile/profile-picture";
import { DraftPicture, saveDraftPicture } from "./TeamPicture";
import { BODY, ErrorLine, FieldLabel, Hairline, NotAddedLine, PeoplePicker, useAction } from "./team-ui";
import { handleText } from "../person-name";

/** Start a group with friends and teammates, optionally named. */
export function NewGroupDialog() {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const inbox = useSocialInbox();
  const contacts = useSocialContacts();
  const [teammates, setTeammates] = useState<Map<string, { person: SocialPerson; team: string }> | null>(null);
  const [name, setName] = useState("");
  const [picture, setPicture] = useState<PreparedPicture | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { busy, error, run } = useAction();
  const creating = useActionClientId();
  const teams = useMemo(() => inbox?.communities ?? [], [inbox?.communities]);
  const teamKey = teams.map((c) => c.id).join(",");
  useEffect(() => {
    let live = true;
    void Promise.all(teams.map(async (team) => ({ team: team.name, people: await loadTeammates([team.id]) }))).then((lists) => {
      if (!live) return;
      const found = new Map<string, { person: SocialPerson; team: string }>();
      for (const list of lists) for (const person of list.people) if (!found.has(person.id)) found.set(person.id, { person, team: list.team });
      setTeammates(found);
    });
    return () => {
      live = false;
    };
  }, [teamKey]);
  const friends = useMemo(() => (contacts?.friends ?? []).filter((f) => f.relation === "friend"), [contacts]);
  const [leftOut, setLeftOut] = useState<{ conversationId: string; names: string[] } | null>(null);
  const people = useMemo(() => {
    const seen = new Set(friends.map((f) => f.id));
    const rest = [...(teammates?.values() ?? [])].filter((x) => !seen.has(x.person.id)).map((x) => x.person);
    return [...friends, ...rest].sort((a, b) => a.name.localeCompare(b.name));
  }, [friends, teammates]);
  const notes = useMemo(() => {
    const out = new Map<string, string>();
    const friendIds = new Set(friends.map((f) => f.id));
    for (const [id, x] of teammates ?? []) if (!friendIds.has(id)) out.set(id, `${handleText(x.person.handle)} · ${x.team}`);
    return out;
  }, [friends, teammates]);
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // One person and no name or picture is a direct message (as on the phone); a name or a picture makes it a group, even with one person.
  const onlyPerson = selected.size === 1 && !name.trim() && !picture ? people.find((p) => selected.has(p.id)) : undefined;
  const create = () =>
    void run("create", async () => {
      if (onlyPerson) {
        const { conversationId } = await socialCall("social.openDm", { personId: onlyPerson.id });
        teamAdmin.close();
        messagesNav.select(conversationId);
        return;
      }
      const made = await creating.once((clientId) => socialCall("social.createGroup", { memberIds: [...selected], ...(name.trim() ? { title: name.trim() } : {}), clientId }));
      await saveDraftPicture({ kind: "group", conversationId: made.conversationId, name: name.trim() }, picture, t("messages.team.picture.failed"));
      if (made.notAdded.length > 0) {
        setLeftOut({ conversationId: made.conversationId, names: made.notAdded.map((id) => people.find((p) => p.id === id)?.name ?? t("messages.someone")) });
        return;
      }
      teamAdmin.close();
      messagesNav.select(made.conversationId);
    });
  return (
    <Dialog id="messages-new-group" open onOpenChange={(open) => !open && teamAdmin.close()} size="md" fit label={t("messages.team.group.newTitle")}>
      <DialogHeader>
        <DialogTitle>{t("messages.team.group.newTitle")}</DialogTitle>
        <DialogCloseButton id="messages-new-group-close" />
      </DialogHeader>
      <col w="full" px={24} pb={14} gap={8}>
        <FieldLabel
          trailing={
            <text {...BODY} color={tk.c.textWeaker}>
              {t("messages.team.optional")}
            </text>
          }
        >
          {t("messages.team.group.name")}
        </FieldLabel>
        <row w="full" gap={8} align="center">
          <box pr={8}>
            <DraftPicture id="messages-new-group-picture" shape="group" seed="new-group" name={name} picture={picture} onChange={setPicture} size={36} />
          </box>
          <col grow={1} minW={0}>
            <TextField id="messages-new-group-name" value={name} placeholder={t("messages.team.group.namePlaceholder")} label={t("messages.team.group.name")} hideLabel maxLength={SOCIAL_LIMITS.titleMaxChars} onValueChange={setName} />
          </col>
        </row>
      </col>
      <col w="full" h={360} px={24} pb={8}>
        {contacts && teammates ? <PeoplePicker id="messages-new-group-picker" people={people} selected={selected} onToggle={toggle} max={SOCIAL_LIMITS.groupMaxMembers - 1} empty={t("messages.team.group.noOneToAdd")} notes={notes} autoFocus /> : null}
      </col>
      <row w="full" px={24}>
        <ErrorLine error={error} />
        <NotAddedLine names={leftOut?.names ?? []} />
      </row>
      <Hairline />
      <row w="full" px={24} py={14} gap={8} align="center">
        <text {...BODY} color={tk.c.textWeak} grow={1}>
          {selected.size > 0 ? tPlural("messages.team.selected", selected.size, { count: selected.size }) : ""}
        </text>
        <Button id="messages-new-group-cancel" size="md" disabled={busy !== null} onPress={() => teamAdmin.close()}>
          {t("common.cancel")}
        </Button>
        {leftOut ? (
          <Button id="messages-new-group-open" variant="primary" size="md" onPress={() => { teamAdmin.close(); messagesNav.select(leftOut.conversationId); }}>
            {t("messages.team.group.open")}
          </Button>
        ) : (
        <Button id="messages-new-group-create" variant="primary" size="md" disabled={selected.size === 0} busy={busy === "create"} onPress={create}>
          {onlyPerson ? t("messages.team.message", { name: onlyPerson.name }) : t("messages.team.group.create")}
        </Button>
        )}
      </row>
    </Dialog>
  );
}