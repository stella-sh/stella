import { memo, useEffect, useState } from "react";
import { provideMessagesLinks } from "../messages-links";
import type { SocialContact, SocialPerson, SocialRelation } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Button, ConfirmDialog, Dialog, DropdownMenu, IconButton, Icons, MenuItem, MenuSeparator, Popover, TextField } from "../../../kit";
import { font, fontSize, look, radius, useTokens } from "../../../theme";
import { MessagesIcons } from "../icons";
import { PersonAvatar, PRESENCE_COLORS } from "../PersonAvatar";
import { socialCall, useSocialInbox } from "../social-source";
import { closePersonCard, openMyProfile, openPersonCard, useProfileOverlays } from "./profile-store";
import { messageDialogs } from "../MessageDialogs";
import { messagePerson, useCanMessage, useRelation } from "./people";
import { socialErrorText } from "./social-errors";
import { nameInText, handleText } from "../person-name";

const NAME = look(fontSize.xl, 650, { lh: 1.25, em: -0.02, family: font.display });
const SUB = look(fontSize.sm, 400, { lh: 1.4 });
const STATUS = look(fontSize.base, 400, { lh: 1.45 });
const ERROR = look(fontSize.sm, 600, { lh: 1.4 });
const CARD_W = 360;

type Confirm = { kind: "removeFriend"; person: SocialPerson } | null;

/** Hosts the person card (hung from what was pressed, or centred) and its block/remove confirmations. */
export const PersonCardHost = memo(function PersonCardHost() {
  const t = useT();
  const { card } = useProfileOverlays();
  const [confirm, setConfirm] = useState<Confirm>(null);
  useEffect(() => {
    provideMessagesLinks({ openPerson: (person, anchorId) => openPersonCard({ person, anchorId }) });
  }, []);
  const body = card ? <PersonCardBody key={card.opened} person={card.person} onConfirm={(c) => { closePersonCard(); setConfirm(c); }} /> : null;
  const displayName = confirm?.person.name ?? "";
  return (
    <>
      {card?.anchorId ? (
        <Popover key={card.opened} id="messages-person-card" anchorTo={card.anchorId} open onOpenChange={(open) => !open && closePersonCard()} side={card.side} align="start" sideOffset={8} width={CARD_W} pad={18} label={card.person.name}>
          {body}
        </Popover>
      ) : (
        <Dialog id="messages-person-card-dialog" open={card !== null} onOpenChange={(open) => !open && closePersonCard()} size="sm" fit label={card?.person.name}>
          <col w="full" px={22} pt={22} pb={20}>
            {body}
          </col>
        </Dialog>
      )}
      <ConfirmDialog
        id="messages-person-remove-confirm"
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={t("messages.profile.card.removeTitle", { name: displayName })}
        body={t("messages.profile.card.removeBody")}
        confirmLabel={t("messages.profile.card.remove")}
        onConfirm={async () => {
          if (!confirm) return;
          try {
            await socialCall("social.removeFriend", { personId: confirm.person.id });
          } catch (cause) {
            throw new Error(socialErrorText(t, cause));
          }
        }}
      />
    </>
  );
});

const relationKey: Partial<Record<SocialRelation, string>> = {
  self: "messages.profile.relation.self",
  friend: "messages.profile.relation.friend",
  outgoing: "messages.profile.relation.outgoing",
  incoming: "messages.profile.relation.incoming",
  blocked: "messages.profile.relation.blocked",
};

function PersonCardBody({ person: given, onConfirm }: { person: SocialPerson; onConfirm: (c: Confirm) => void }) {
  const t = useT();
  const tk = useTokens();
  const known = useRelation(given);
  const { relation, contact } = known;
  const canMessage = useCanMessage(given, known) === true;
  const me = useSocialInbox()?.me ?? null;
  const person: SocialPerson | SocialContact = relation === "self" && me ? me : (contact ?? given);
  const nickname = contact?.nickname ?? null;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingNickname, setEditingNickname] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const run = async (key: string, work: () => Promise<unknown>, place: Parameters<typeof socialErrorText>[2] = "generic", close = false) => {
    setBusy(key);
    setError(null);
    try {
      await work();
      if (close) closePersonCard();
    } catch (cause) {
      setError(socialErrorText(t, cause, place));
    } finally {
      setBusy(null);
    }
  };

  const message = () => void run("message", () => messagePerson(person.id, contact), "message", true);
  const addFriend = () => void run("add", () => socialCall("social.requestFriend", { personId: person.id }), "request");
  const accept = () => void run("accept", () => socialCall("social.respondFriend", { personId: person.id, accept: true }), "request");
  const decline = () => void run("decline", () => socialCall("social.respondFriend", { personId: person.id, accept: false }), "request");
  const unblock = () => void run("unblock", () => socialCall("social.unblock", { personId: person.id }));
  const cancel = () => void run("cancel", () => socialCall("social.cancelFriendRequest", { personId: person.id }), "request");

  const presence = person.presence && person.presence !== "offline" ? person.presence : null;
  const relationLabel = relationKey[relation] ? t(relationKey[relation]!) : null;
  const subline = [nickname ? person.name : null, handleText(person.handle), relationLabel].filter(Boolean).join(" · ");

  const primary = (() => {
    switch (relation) {
      case "self":
        return (
          <Button id="messages-person-edit" variant="secondary" size="md" w="full" icon={Icons.stella.Pencil} onPress={() => openMyProfile()}>
            {t("messages.profile.card.editProfile")}
          </Button>
        );
      case "friend":
        return (
          <Button id="messages-person-message" variant="primary" size="md" w="full" icon={MessagesIcons.Messages} busy={busy === "message"} onPress={message}>
            {t("messages.profile.card.message")}
          </Button>
        );
      case "incoming":
        return (
          <row w="full" gap={8}>
            <box grow={1} minW={0}><Button id="messages-person-accept" variant="primary" size="md" w="full" busy={busy === "accept"} onPress={accept}>
              {t("messages.requests.accept")}
            </Button></box>
            <box grow={1} minW={0}><Button id="messages-person-decline" variant="secondary" size="md" w="full" busy={busy === "decline"} onPress={decline}>
              {t("messages.requests.decline")}
            </Button></box>
          </row>
        );
      case "blocked":
        return (
          <Button id="messages-person-unblock" variant="secondary" size="md" w="full" busy={busy === "unblock"} onPress={unblock}>
            {t("messages.profile.card.unblock")}
          </Button>
        );
      case "outgoing":
        return (
          <row w="full" gap={8}>
            {canMessage ? <box grow={1} minW={0}><Button id="messages-person-message" variant="secondary" size="md" w="full" icon={MessagesIcons.Messages} busy={busy === "message"} onPress={message}>
              {t("messages.profile.card.message")}
            </Button></box> : null}
            <box grow={1} minW={0}><Button id="messages-person-requested" variant="secondary" size="md" w="full" disabled icon={Icons.stella.Check}>
              {t("messages.profile.card.requested")}
            </Button></box>
          </row>
        );
      default:
        return (
          <row w="full" gap={8}>
            <box grow={1} minW={0}><Button id="messages-person-add" variant="primary" size="md" w="full" icon={MessagesIcons.UserPlus} busy={busy === "add"} onPress={addFriend}>
              {t("messages.profile.card.addFriend")}
            </Button></box>
            {canMessage ? <box grow={1} minW={0}><Button id="messages-person-message" variant="secondary" size="md" w="full" icon={MessagesIcons.Messages} busy={busy === "message"} onPress={message}>
              {t("messages.profile.card.message")}
            </Button></box> : null}
          </row>
        );
    }
  })();

  const canNickname = relation === "friend" || relation === "outgoing" || relation === "incoming";
  const menu =
    relation === "self" ? null : (
      <DropdownMenu
        id="messages-person-menu"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        side="bottom"
        align="end"
        minW={210}
        trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} label={t("messages.profile.card.more")} title={t("messages.profile.card.more")} size="lg" variant="subtle" expanded={trigger.open} onPress={trigger.toggle} />}
      >
        {canNickname ? (
          <MenuItem id="messages-person-nickname" icon={Icons.stella.Pencil} onSelect={() => setEditingNickname(true)}>
            {nickname ? t("messages.profile.card.changeNickname") : t("messages.profile.card.setNickname")}
          </MenuItem>
        ) : null}
        {relation === "outgoing" ? (
          <MenuItem id="messages-person-cancel-request" icon={Icons.stella.X} onSelect={cancel}>
            {t("messages.profile.card.cancelRequest")}
          </MenuItem>
        ) : null}
        {relation === "friend" ? (
          <MenuItem id="messages-person-remove" icon={Icons.stella.Minus} onSelect={() => onConfirm({ kind: "removeFriend", person })}>
            {t("messages.profile.card.remove")}
          </MenuItem>
        ) : null}
        {canNickname ? <MenuSeparator /> : null}
        {relation !== "blocked" ? (
          <MenuItem id="messages-person-block" icon={MessagesIcons.Ban} destructive onSelect={() => { closePersonCard(); messageDialogs.open({ kind: "block", personId: person.id, name: nameInText(person, person.handle, true) }); }}>
            {t("messages.profile.card.block")}
          </MenuItem>
        ) : null}
        <MenuItem id="messages-person-report" icon={MessagesIcons.Flag} destructive onSelect={() => { closePersonCard(); messageDialogs.open({ kind: "report", target: { kind: "person", personId: person.id }, ...(relation === "blocked" ? {} : { personId: person.id }), name: nameInText(person, person.handle, true) }); }}>
          {t("messages.profile.card.report")}
        </MenuItem>
      </DropdownMenu>
    );

  return (
    <col id="messages-person-card-body" w="full" gap={14}>
      <row w="full" gap={14} align="center">
        <PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={56} />
        <col grow={1} minW={0} gap={2}>
          <text {...NAME} color={tk.c.textStrong} nowrap truncate selectable>
            {nickname ?? person.name}
          </text>
          <text {...SUB} color={tk.c.textWeak} nowrap truncate selectable>
            {subline}
          </text>
          {presence ? (
            <row gap={6} align="center">
              <box w={7} h={7} radius={radius.full} fill={PRESENCE_COLORS[presence]} />
              <text {...SUB} color={tk.c.textWeak} nowrap>
                {t(`messages.presence.${presence}`)}
              </text>
            </row>
          ) : null}
        </col>
      </row>
      {person.status ? (
        <text {...STATUS} color={tk.c.textBase} maxLines={3} truncate selectable wrapAnywhere>
          {person.status}
        </text>
      ) : null}
      {editingNickname ? <NicknameEditor person={person} nickname={nickname} onDone={() => setEditingNickname(false)} /> : null}
      {error ? (
        <text {...ERROR} color={tk.c.destructive} role="alert">
          {error}
        </text>
      ) : null}
      {!editingNickname ? (
        <row w="full" gap={8} align="center">
          <box grow={1} minW={0}>
            {primary}
          </box>
          {menu}
        </row>
      ) : null}
    </col>
  );
}

function NicknameEditor({ person, nickname, onDone }: { person: SocialPerson; nickname: string | null; onDone: () => void }) {
  const t = useT();
  const [value, setValue] = useState(nickname ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setValue(nickname ?? ""), [nickname]);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = value.replace(/\s+/gu, " ").trim();
      await socialCall("social.setNickname", { personId: person.id, nickname: next || null });
      onDone();
    } catch (cause) {
      setError(socialErrorText(t, cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <col w="full" gap={8}>
      <TextField id="messages-person-nickname-field" value={value} label={t("messages.profile.card.nicknameLabel")} placeholder={person.name} description={t("messages.profile.card.nicknameHint")} autoFocus maxLength={SOCIAL_LIMITS.nicknameMaxChars} onValueChange={setValue} onSubmit={() => void save()} onEscape={onDone} error={error ?? undefined} />
      <row w="full" gap={8} justify="end">
        <Button id="messages-person-nickname-cancel" size="sm" onPress={onDone}>
          {t("common.cancel")}
        </Button>
        <Button id="messages-person-nickname-save" variant="primary" size="sm" busy={busy} onPress={() => void save()}>
          {t("messages.profile.save")}
        </Button>
      </row>
    </col>
  );
}

