import { memo, useEffect, useState } from "react";
import { provideMessagesLinks } from "../messages-links";
import type { SocialInvitePreview } from "@stella/contracts/backend/social";
import { useT, useTPlural } from "@/shared/i18n";
import { Button, ButtonSpinner, Dialog, DialogCloseButton, EmptyState } from "../../../kit";
import { font, fontSize, look, radius, useTokens } from "../../../theme";
import { messagesNav } from "../messages-nav";
import { GroupAvatar, PersonAvatar, TeamAvatar } from "../PersonAvatar";
import { socialCall } from "../social-source";
import { closeInvite, openInvite, useProfileOverlays } from "./profile-store";
import { messagePerson, useRelation } from "./people";
import { socialErrorText } from "./social-errors";
import { handleText } from "../person-name";
import { answerPendingInvite, inviteEventKind, recordInviteStep, usePendingInviteHost } from "./pending-invite";

const TITLE = look(fontSize["2xl"], 650, { lh: 1.2, em: -0.02, family: font.display });
const BODY = look(fontSize.md, 400, { lh: 1.45 });
const SUB = look(fontSize.sm, 400, { lh: 1.4 });
const ERROR = look(fontSize.sm, 600, { lh: 1.4 });

type Loaded = { state: "loading" } | { state: "failed"; message: string } | { state: "ready"; preview: SocialInvitePreview };

/** Mounted once: what an invite link leads to (a person or a team), and joining it. */
export const InviteHost = memo(function InviteHost() {
  const t = useT();
  const { invite } = useProfileOverlays();
  useEffect(() => {
    provideMessagesLinks({ openInvite });
  }, []);
  usePendingInviteHost();
  return (
    <Dialog id="messages-invite" open={invite !== null} onOpenChange={(open) => !open && dismissInvite(invite?.code)} size="sm" fit label={t("messages.profile.invite.title")}>
      <row w="full" justify="end" pt={12} pr={12}>
        <DialogCloseButton id="messages-invite-close" />
      </row>
      {invite ? <InviteBody key={invite.opened} code={invite.code} /> : null}
    </Dialog>
  );
});

/** Closing the card is an answer (Not now): a waiting invite doesn't come back. */
function dismissInvite(code: string | undefined) {
  if (code) answerPendingInvite(code);
  closeInvite();
}

/** One press: counted, joined or added, and the person lands in the conversation it leads to. */
async function acceptInvite(code: string, preview: SocialInvitePreview): Promise<SocialInvitePreview & { conversationId?: string }> {
  const kind = inviteEventKind(preview);
  recordInviteStep("invite/accept", kind);
  const accepted = await socialCall("social.acceptInvite", { code });
  recordInviteStep("invite/join", kind);
  answerPendingInvite(code);
  return accepted;
}

function InviteBody({ code }: { code: string }) {
  const t = useT();
  const tk = useTokens();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  useEffect(() => {
    let live = true;
    void socialCall("social.previewInvite", { code }).then(
      (preview) => live && setLoaded({ state: "ready", preview }),
      (cause: unknown) => live && setLoaded({ state: "failed", message: socialErrorText(t, cause, "invite") }),
    );
    return () => {
      live = false;
    };
  }, [code, t]);
  if (loaded.state === "loading") {
    return (
      <col w="full" h={220} center>
        <ButtonSpinner size={22} color={tk.c.textWeak} />
      </col>
    );
  }
  if (loaded.state === "failed") {
    return (
      <col w="full" pb={28} px={24} center>
        <EmptyState id="messages-invite-failed" motif="unavailable" size="compact" title={t("messages.profile.invite.failedTitle")} body={loaded.message} />
      </col>
    );
  }
  if (loaded.preview.kind === "friend") return <FriendInvite code={code} preview={loaded.preview} />;
  if (loaded.preview.kind === "group") return <GroupInvite code={code} preview={loaded.preview} />;
  return <TeamInvite code={code} preview={loaded.preview} />;
}

function Frame({ art, title, sub, body, error, children }: { art: React.ReactNode; title: string; sub: string; body: string; error: string | null; children: React.ReactNode }) {
  const tk = useTokens();
  return (
    <col id="messages-invite-body" w="full" px={32} pb={28} gap={18} align="center">
      {art}
      <col w="full" gap={4} align="center">
        <text {...TITLE} color={tk.c.textStrong} textAlign="center" maxLines={2} truncate>
          {title}
        </text>
        <text {...SUB} color={tk.c.textWeak} textAlign="center" nowrap truncate>
          {sub}
        </text>
      </col>
      <text {...BODY} color={tk.c.textBase} textAlign="center">
        {body}
      </text>
      {error ? (
        <text {...ERROR} color={tk.c.destructive} textAlign="center" role="alert">
          {error}
        </text>
      ) : null}
      <col w="full" gap={8}>
        {children}
      </col>
    </col>
  );
}

function FriendInvite({ code, preview }: { code: string; preview: Extract<SocialInvitePreview, { kind: "friend" }> }) {
  const t = useT();
  const { relation: liveRelation, contact } = useRelation(preview.person);
  const [answered, setAnswered] = useState<SocialInvitePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const person = preview.person;
  const relation = liveRelation !== "none" ? liveRelation : answered && answered.kind === "friend" ? answered.relation : preview.relation;
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const accepted = await acceptInvite(code, preview);
      if (accepted.conversationId) {
        closeInvite();
        messagesNav.select(accepted.conversationId);
        return;
      }
      setAnswered(accepted);
    } catch (cause) {
      setError(socialErrorText(t, cause, "invite"));
    } finally {
      setBusy(false);
    }
  };
  const message = async () => {
    setBusy(true);
    try {
      await messagePerson(person.id, contact);
      dismissInvite(code);
      messagesNav.open();
    } catch (cause) {
      setError(socialErrorText(t, cause, "message"));
    } finally {
      setBusy(false);
    }
  };
  const body =
    relation === "self"
      ? t("messages.profile.invite.yours")
      : relation === "friend"
        ? t("messages.profile.invite.friends", { name: person.name })
        : relation === "outgoing"
          ? t("messages.profile.invite.requested", { name: person.name })
          : relation === "blocked"
            ? t("messages.profile.invite.blocked", { name: person.name })
            : t("messages.profile.invite.friendBody", { name: person.name });
  return (
    <Frame art={<PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={72} />} title={person.name} sub={handleText(person.handle)} body={body} error={error}>
      {relation === "friend" ? (
        <Button id="messages-invite-message" variant="primary" size="lg" w="full" busy={busy} onPress={() => void message()}>
          {t("messages.profile.card.message")}
        </Button>
      ) : relation === "none" || relation === "incoming" ? (
        <>
          <Button id="messages-invite-accept" variant="primary" size="lg" w="full" busy={busy} onPress={() => void accept()}>
            {t("messages.profile.card.addFriend")}
          </Button>
          <Button id="messages-invite-not-now" variant="ghost" size="lg" w="full" disabled={busy} onPress={() => dismissInvite(code)}>
            {t("messages.profile.invite.notNow")}
          </Button>
        </>
      ) : (
        <Button id="messages-invite-done" size="lg" w="full" onPress={() => dismissInvite(code)}>
          {t("messages.profile.invite.done")}
        </Button>
      )}
    </Frame>
  );
}

function TeamInvite({ code, preview }: { code: string; preview: Extract<SocialInvitePreview, { kind: "community" }> }) {
  const t = useT();
  const tPlural = useTPlural();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = preview.community;
  const join = async () => {
    setBusy(true);
    setError(null);
    try {
      const joined = await acceptInvite(code, preview);
      closeInvite();
      if (joined.conversationId) messagesNav.select(joined.conversationId);
      else messagesNav.open();
    } catch (cause) {
      setError(socialErrorText(t, cause, "invite"));
    } finally {
      setBusy(false);
    }
  };
  const art = team.iconUrl ? <image src={team.iconUrl} w={72} h={72} fit="cover" radius={radius["3xl"]} /> : <TeamAvatar id={team.id} name={team.name} size={72} />;
  return (
    <Frame
      art={art}
      title={team.name}
      sub={tPlural("messages.members", team.memberCount)}
      body={preview.joined ? t("messages.profile.invite.teamJoined") : preview.from ? t("messages.profile.invite.teamFrom", { name: preview.from.name }) : t("messages.profile.invite.teamBody")}
      error={error}
    >
      {preview.joined ? (
        <Button id="messages-invite-done" size="lg" w="full" onPress={() => dismissInvite(code)}>
          {t("messages.profile.invite.done")}
        </Button>
      ) : (
        <>
          <Button id="messages-invite-join" variant="primary" size="lg" w="full" busy={busy} onPress={() => void join()}>
            {t("messages.profile.invite.join")}
          </Button>
          <Button id="messages-invite-not-now" variant="ghost" size="lg" w="full" disabled={busy} onPress={() => dismissInvite(code)}>
            {t("messages.profile.invite.notNow")}
          </Button>
        </>
      )}
    </Frame>
  );
}

function GroupInvite({ code, preview }: { code: string; preview: Extract<SocialInvitePreview, { kind: "group" }> }) {
  const t = useT();
  const tPlural = useTPlural();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const group = preview.group;
  const title = group.title || t("messages.profile.invite.groupUntitled");
  const join = async () => {
    setBusy(true);
    setError(null);
    try {
      const joined = await acceptInvite(code, preview);
      closeInvite();
      messagesNav.select(joined.conversationId ?? group.id);
    } catch (cause) {
      setError(socialErrorText(t, cause, "invite"));
    } finally {
      setBusy(false);
    }
  };
  const art = group.iconUrl ? <image src={group.iconUrl} w={72} h={72} fit="cover" radius={radius.full} /> : <GroupAvatar size={72} src={null} />;
  return (
    <Frame
      art={art}
      title={title}
      sub={tPlural("messages.members", group.memberCount)}
      body={preview.joined ? t("messages.profile.invite.groupJoined") : preview.from ? t("messages.profile.invite.groupFrom", { name: preview.from.name }) : t("messages.profile.invite.groupBody")}
      error={error}
    >
      {preview.joined ? (
        <Button id="messages-invite-done" size="lg" w="full" onPress={() => dismissInvite(code)}>
          {t("messages.profile.invite.done")}
        </Button>
      ) : (
        <>
          <Button id="messages-invite-join" variant="primary" size="lg" w="full" busy={busy} onPress={() => void join()}>
            {t("messages.profile.invite.joinGroup")}
          </Button>
          <Button id="messages-invite-not-now" variant="ghost" size="lg" w="full" disabled={busy} onPress={() => dismissInvite(code)}>
            {t("messages.profile.invite.notNow")}
          </Button>
        </>
      )}
    </Frame>
  );
}