import { useEffect, useMemo, useState } from "react";
import type { SocialCommunity, SocialInvite } from "@stella/contracts/backend/social";
import { useT, useLocale } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, Icons, Select } from "../../../kit";
import { useTokens } from "../../../theme";
import { socialCall, useActionClientId, useSocialContacts } from "../social-source";
import { isTeamAdmin, teamAdmin } from "./team-admin";
import { useInvites, useMembers } from "./team-data";
import { BODY, CopyField, EmptyLine, ErrorLine, NotAddedLine, FieldLabel, Hairline, PersonRow, SearchField, matchesPerson, useAction } from "./team-ui";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export const EXPIRY_CHOICES = [
  { value: "1h", ms: HOUR },
  { value: "1d", ms: DAY },
  { value: "7d", ms: 7 * DAY },
  { value: "30d", ms: 30 * DAY },
  { value: "never", ms: null },
] as const;
export const USES_CHOICES = ["none", "1", "5", "10", "25", "100"] as const;
export type ExpiryChoice = (typeof EXPIRY_CHOICES)[number]["value"];
export type UsesChoice = (typeof USES_CHOICES)[number];

export const inviteIsLive = (invite: SocialInvite, now = Date.now()) => (invite.expiresAt === null || invite.expiresAt > now) && (invite.maxUses === null || invite.uses < invite.maxUses);

export function useInviteText() {
  const t = useT();
  const locale = useLocale();
  return (invite: SocialInvite): string => {
    const expiry = invite.expiresAt === null ? t("messages.team.invites.neverExpires") : t("messages.team.invites.expires", { when: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(invite.expiresAt) });
    const uses = invite.maxUses === null ? t("messages.team.invites.uses", { count: invite.uses }) : t("messages.team.invites.usesOf", { count: invite.uses, max: invite.maxUses });
    return `${expiry} · ${uses}`;
  };
}

export const inviteArgs = (expiry: ExpiryChoice, uses: UsesChoice) => {
  const ms = EXPIRY_CHOICES.find((c) => c.value === expiry)?.ms ?? null;
  return { ...(ms !== null ? { expiresInMs: ms } : {}), ...(uses !== "none" ? { maxUses: Number(uses) } : {}) };
};

export function InviteOptions({ id, expiry, uses, onExpiry, onUses }: { id: string; expiry: ExpiryChoice; uses: UsesChoice; onExpiry: (v: ExpiryChoice) => void; onUses: (v: UsesChoice) => void }) {
  const t = useT();
  const expiryOptions = EXPIRY_CHOICES.map((c) => ({ value: c.value, label: t(`messages.team.invites.expiry.${c.value}`) }));
  const usesOptions = USES_CHOICES.map((u) => ({ value: u, label: u === "none" ? t("messages.team.invites.noLimit") : t("messages.team.invites.maxUses", { count: Number(u) }) }));
  return (
    <row w="full" gap={10}>
      <col grow={1} basis={0} gap={6}>
        <FieldLabel>{t("messages.team.invites.expireAfter")}</FieldLabel>
        <Select id={`${id}-expiry`} value={expiry} options={expiryOptions} label={t("messages.team.invites.expireAfter")} hideLabel onValueChange={onExpiry} />
      </col>
      <col grow={1} basis={0} gap={6}>
        <FieldLabel>{t("messages.team.invites.maxUsesLabel")}</FieldLabel>
        <Select id={`${id}-uses`} value={uses} options={usesOptions} label={t("messages.team.invites.maxUsesLabel")} hideLabel onValueChange={onUses} />
      </col>
    </row>
  );
}

/** Share a team's invite link and add friends straight in. */
export function InviteDialog({ team, focus }: { team: SocialCommunity; focus: "link" | "people" }) {
  const t = useT();
  const admin = isTeamAdmin(team);
  return (
    <Dialog id="messages-team-invite" open onOpenChange={(open) => !open && teamAdmin.finish()} size="md" fit label={t("messages.team.invite.title", { team: team.name })}>
      <DialogHeader>
        <DialogTitle>{t("messages.team.invite.title", { team: team.name })}</DialogTitle>
        <DialogCloseButton id="messages-team-invite-close" />
      </DialogHeader>
      <col w="full" px={24} pb={20} gap={18}>
        {admin ? <LinkSection team={team} /> : <NotAdminNote />}
        {admin ? (
          <>
            <Hairline />
            <AddFriendsSection team={team} autoFocus={focus === "people"} />
          </>
        ) : null}
        <row w="full" justify="end">
          <Button id="messages-team-invite-done" variant="primary" size="lg" onPress={() => teamAdmin.finish()}>
            {t("messages.team.done")}
          </Button>
        </row>
      </col>
    </Dialog>
  );
}

function NotAdminNote() {
  const t = useT();
  const tk = useTokens();
  return (
    <text {...BODY} color={tk.c.textWeak}>
      {t("messages.team.invite.notAdmin")}
    </text>
  );
}

function LinkSection({ team }: { team: SocialCommunity }) {
  const t = useT();
  const tk = useTokens();
  const invites = useInvites(team.id, true);
  const describe = useInviteText();
  const [made, setMade] = useState<SocialInvite | null>(null);
  const [editing, setEditing] = useState(false);
  const [expiry, setExpiry] = useState<ExpiryChoice>("7d");
  const [uses, setUses] = useState<UsesChoice>("none");
  const { busy, error, run } = useAction();
  const creating = useActionClientId();
  const current = made ?? invites.data?.find((invite) => inviteIsLive(invite)) ?? null;
  useEffect(() => {
    if (!invites.data || current || busy) return;
    void run("make", async () => setMade(await creating.once((clientId) => socialCall("social.createInvite", { communityId: team.id, ...inviteArgs("7d", "none"), clientId }))));
  }, [invites.data, current, busy, run, team.id, creating]);
  const makeNew = () =>
    void run("make", async () => {
      setMade(await creating.once((clientId) => socialCall("social.createInvite", { communityId: team.id, ...inviteArgs(expiry, uses), clientId })));
      setEditing(false);
    });
  return (
    <col w="full" gap={8}>
      <FieldLabel>{t("messages.team.invite.link")}</FieldLabel>
      <CopyField id="messages-team-invite-copy" value={current?.url ?? null} placeholder={t("messages.team.invite.making")} />
      <row w="full" align="center" justify="between" gap={8}>
        <text {...BODY} color={tk.c.textWeak} shrink minW={0} nowrap truncate>
          {current ? describe(current) : ""}
        </text>
        <Button id="messages-team-invite-edit" variant="ghost" size="sm" icon={Icons.stella.SlidersHorizontal} expanded={editing} onPress={() => setEditing((v) => !v)}>
          {t("messages.team.invite.editLink")}
        </Button>
      </row>
      {editing ? (
        <col w="full" gap={10} pt={2}>
          <InviteOptions id="messages-team-invite" expiry={expiry} uses={uses} onExpiry={setExpiry} onUses={setUses} />
          <row w="full" justify="end">
            <Button id="messages-team-invite-new" size="md" busy={busy === "make"} onPress={makeNew}>
              {t("messages.team.invite.newLink")}
            </Button>
          </row>
        </col>
      ) : null}
      <ErrorLine error={error ?? invites.error} />
    </col>
  );
}

function AddFriendsSection({ team, autoFocus }: { team: SocialCommunity; autoFocus: boolean }) {
  const t = useT();
  const contacts = useSocialContacts();
  const [revision, setRevision] = useState(0);
  const members = useMembers({ communityId: team.id }, revision);
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  const [leftOut, setLeftOut] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const { busy, error, run } = useAction();
  const inTeam = useMemo(() => new Set((members.data ?? []).map((m) => m.id)), [members.data]);
  const friends = useMemo(() => (contacts?.friends ?? []).filter((f) => f.relation === "friend" && (!inTeam.has(f.id) || added.has(f.id))), [contacts, inTeam, added]);
  const shown = friends.filter((f) => matchesPerson(f, query));
  const add = (personId: string) =>
    void run(personId, async () => {
      const result = await socialCall("social.addCommunityMembers", { communityId: team.id, memberIds: [personId] });
      if (result.notAdded.includes(personId)) {
        setLeftOut((prev) => new Set(prev).add(personId));
        return;
      }
      setAdded((prev) => new Set(prev).add(personId));
      setRevision((n) => n + 1);
    });
  return (
    <col w="full" gap={8}>
      <FieldLabel>{t("messages.team.invite.addFriends")}</FieldLabel>
      {friends.length > 4 ? <SearchField id="messages-team-invite-search" value={query} onValueChange={setQuery} placeholder={t("messages.team.searchFriends")} autoFocus={autoFocus} /> : null}
      <col w="full" maxH={232} scrollY gap={1} mx={-10}>
        {!contacts || !members.data ? null : shown.length === 0 ? (
          <EmptyLine>{friends.length === 0 ? t("messages.team.invite.noFriends") : t("messages.team.noMatches")}</EmptyLine>
        ) : (
          shown.map((friend) => {
            const done = added.has(friend.id);
            return (
              <PersonRow
                key={friend.id}
                id={`messages-team-invite-friend-${friend.handle}`}
                person={friend}
                trailing={
                  <Button id={`messages-team-invite-add-${friend.handle}`} size="sm" variant={done ? "ghost" : "secondary"} disabled={done} icon={done ? Icons.stella.Check : undefined} busy={busy === friend.id} onPress={() => add(friend.id)}>
                    {done ? t("messages.team.invite.added") : t("messages.team.invite.add")}
                  </Button>
                }
              />
            );
          })
        )}
      </col>
      <ErrorLine error={error ?? members.error} />
      <NotAddedLine names={friends.filter((f) => leftOut.has(f.id)).map((f) => f.name)} />
    </col>
  );
}