import { useEffect, useState } from "react";
import type { SocialContact, SocialInvite } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, IconButton, Icons, showToast, TextField, withStroke } from "../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import { MessagesIcons } from "./icons";
import { PersonAvatar } from "./PersonAvatar";
import { messagesNav, useMessagesNav } from "./messages-nav";
import { messagesLinks } from "./messages-links";
import { handleBesideName, handleText } from "./person-name";
import { socialCall, useSocialInbox } from "./social-source";

const LABEL = look(fontSize.sm, 600, { lh: 1.4 });
const BODY = look(fontSize.sm, 400, { lh: 1.4 });
const NAME = look(fontSize.base, 600, { lh: 1.3 });
const INVITE = /stella\.sh\/i\/[\w-]+/u;

function PersonLine({ person, children }: { person: SocialContact; children?: React.ReactNode }) {
  const tk = useTokens();
  const guard = handleBesideName(person);
  return (
    <row id={`messages-friends-${person.handle}`} w="full" gap={10} align="center" h={44}>
      <box role="button" label={person.name} focusable radius={radius.full} onPress={() => messagesLinks.openPerson(person)}>
        <PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={30} />
      </box>
      <col grow={1} minW={0}>
        <text {...NAME} color={tk.c.textStrong} nowrap truncate>
          {person.name}
        </text>
        <text {...BODY} color={tk.c.textWeak} nowrap>
          {guard ?? handleText(person.handle)}
        </text>
      </col>
      {children}
    </row>
  );
}

const act = (p: Promise<unknown>, failed: string) => void p.catch(() => showToast(failed));

/** Friend requests waiting for you and the ones you sent, adding someone by @handle, and your invite link. */
export function AddFriendDialog() {
  const t = useT();
  const tk = useTokens();
  const nav = useMessagesNav();
  const inbox = useSocialInbox();
  const [handle, setHandle] = useState("");
  const [found, setFound] = useState<SocialContact | null | undefined>(undefined);
  const [sent, setSent] = useState<string | null>(null);
  const [invite, setInvite] = useState<SocialInvite | null>(null);
  const [copied, setCopied] = useState(false);
  const failed = t("messages.failed");
  useEffect(() => {
    if (!nav.addFriendOpen) {
      setHandle("");
      setCopied(false);
      setSent(null);
      return;
    }
    void socialCall("social.friendInvite", {}).then(setInvite, () => {});
  }, [nav.addFriendOpen]);
  const value = handle.trim();
  const isLink = INVITE.test(value);
  useEffect(() => {
    const h = value.replace(/^@/u, "").toLowerCase();
    if (isLink || h.length < 3) {
      setFound(undefined);
      return;
    }
    let live = true;
    void socialCall("social.lookup", { handle: h }).then((hit) => live && setFound(hit), () => live && setFound(null));
    return () => {
      live = false;
    };
  }, [value, isLink]);
  const card = mixOklch(tk.c.foreground, tk.dark ? 5 : 3.5, "transparent");
  const incoming = inbox?.incomingRequests ?? [];
  const outgoing = inbox?.outgoingRequests ?? [];
  const request = async (person: SocialContact) => {
    try {
      await socialCall("social.requestFriend", { personId: person.id });
      setSent(person.id);
    } catch {
      showToast(failed);
    }
  };
  return (
    <Dialog id="messages-add-friend" open={nav.addFriendOpen} onOpenChange={(open) => messagesNav.setAddFriendOpen(open)} size="sm" fit label={t("messages.friends.title")}>
      <DialogHeader>
        <DialogTitle>{t("messages.friends.title")}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <col w="full" px={24} pb={24} gap={18} maxH={620} scrollY>
        {incoming.length > 0 ? (
          <col w="full" gap={4}>
            <text {...LABEL} color={tk.c.textStrong}>
              {t("messages.friends.waiting")}
            </text>
            {incoming.map((r) => (
              <PersonLine key={r.id} person={r}>
                <IconButton id={`messages-request-decline-${r.handle}`} icon={Icons.stella.X} label={t("messages.requests.decline")} title={t("messages.requests.decline")} size="sm" onPress={() => act(socialCall("social.respondFriend", { personId: r.id, accept: false }), failed)} />
                <IconButton id={`messages-request-accept-${r.handle}`} icon={withStroke(Icons.stella.Check, 2.4)} label={t("messages.requests.accept")} title={t("messages.requests.accept")} size="sm" variant="primary" onPress={() => act(socialCall("social.respondFriend", { personId: r.id, accept: true }), failed)} />
              </PersonLine>
            ))}
          </col>
        ) : null}
        <col w="full" gap={8}>
          <text {...LABEL} color={tk.c.textStrong}>
            {t("messages.addFriend.byHandle")}
          </text>
          <TextField id="messages-add-friend-handle" value={handle} placeholder={t("messages.friends.handleOrLink")} label={t("messages.addFriend.byHandle")} hideLabel autoFocus onValueChange={setHandle} onSubmit={() => isLink && messagesLinks.openInvite(value)} />
          {isLink ? (
            <row w="full" justify="end">
              <Button id="messages-add-friend-open-link" variant="primary" size="sm" onPress={() => { messagesNav.setAddFriendOpen(false); messagesLinks.openInvite(value); }}>
                {t("messages.friends.openLink")}
              </Button>
            </row>
          ) : found ? (
            <row w="full" gap={10} align="center" py={8} px={10} radius={radius.xl} fill={card}>
              <box id="messages-add-friend-found" role="button" label={found.name} focusable radius={radius.full} onPress={() => messagesLinks.openPerson(found, "messages-add-friend-found")}>
                <PersonAvatar id={found.id} name={found.name} src={found.avatarUrl} size={32} />
              </box>
              <col grow={1} minW={0} onPress={() => messagesLinks.openPerson(found, "messages-add-friend-found")}>
                <text {...NAME} color={tk.c.textStrong} nowrap truncate>
                  {found.name}
                </text>
                <text {...BODY} color={tk.c.textWeak} nowrap>
                  {handleText(found.handle)}
                </text>
              </col>
              {found.relation === "friend" ? (
                <text {...BODY} color={tk.c.textWeak}>
                  {t("messages.friends.already")}
                </text>
              ) : sent === found.id || found.relation === "outgoing" ? (
                <text {...BODY} color={tk.c.textWeak}>
                  {t("messages.friends.sentShort")}
                </text>
              ) : (
                <Button id="messages-add-friend-send" variant="primary" size="sm" icon={MessagesIcons.UserPlus} onPress={() => void request(found)}>
                  {found.relation === "incoming" ? t("messages.requests.accept") : t("messages.addFriend.send")}
                </Button>
              )}
            </row>
          ) : found === null ? (
            <text {...BODY} color={tk.c.textWeak}>
              {t("messages.addFriend.notFound")}
            </text>
          ) : null}
        </col>
        {outgoing.length > 0 ? (
          <col w="full" gap={4}>
            <text {...LABEL} color={tk.c.textStrong}>
              {t("messages.friends.sent")}
            </text>
            {outgoing.map((r) => (
              <PersonLine key={r.id} person={r}>
                <Button id={`messages-request-cancel-${r.handle}`} variant="ghost" size="sm" onPress={() => act(socialCall("social.cancelFriendRequest", { personId: r.id }), failed)}>
                  {t("messages.friends.cancel")}
                </Button>
              </PersonLine>
            ))}
          </col>
        ) : null}
        <box w="full" h={1} fill={tk.c.borderWeak} />
        <col w="full" gap={8}>
          <text {...LABEL} color={tk.c.textStrong}>
            {t("messages.addFriend.yourLink")}
          </text>
          <row w="full" gap={8} align="center" h={36} pl={12} pr={4} radius={radius.lg} fill={card} border={tk.c.borderWeak}>
            <text {...BODY} size={fontSize.base} color={tk.c.textBase} grow={1} minW={0} nowrap truncate selectable>
              {invite?.url ?? ""}
            </text>
            <Button id="messages-add-friend-copy" variant="ghost" size="sm" icon={copied ? Icons.stella.Check : Icons.stella.Copy} onPress={() => {
              if (!invite) return;
              void copyTextToClipboard(invite.url).then((ok) => ok && setCopied(true));
            }}>
              {copied ? t("messages.addFriend.copied") : t("messages.addFriend.copy")}
            </Button>
          </row>
          <text {...BODY} color={tk.c.textWeak}>
            {t("messages.addFriend.linkHint")}
          </text>
        </col>
      </col>
    </Dialog>
  );
}