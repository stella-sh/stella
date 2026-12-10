import { useEffect, useState } from "react";
import type { SocialContact, SocialInvite } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, Icons, TextField } from "../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import { MessagesIcons } from "./icons";
import { PersonAvatar } from "./PersonAvatar";
import { messagesNav, useMessagesNav } from "./messages-nav";
import { socialCall, useSocialInbox } from "./social-source";

const LABEL = look(fontSize.sm, 600, { lh: 1.4 });
const BODY = look(fontSize.sm, 400, { lh: 1.4 });
const NAME = look(fontSize.base, 600, { lh: 1.3 });

/** Add a friend by their exact @handle or share your own invite link; requests you sent wait below. */
export function AddFriendDialog() {
  const t = useT();
  const tk = useTokens();
  const nav = useMessagesNav();
  const inbox = useSocialInbox();
  const [handle, setHandle] = useState("");
  const [found, setFound] = useState<SocialContact | null | undefined>(undefined);
  const [invite, setInvite] = useState<SocialInvite | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!nav.addFriendOpen) return;
    void socialCall("social.friendInvite", {}).then(setInvite);
  }, [nav.addFriendOpen]);
  useEffect(() => {
    const value = handle.trim().replace(/^@/u, "");
    if (value.length < 3) {
      setFound(undefined);
      return;
    }
    let live = true;
    void socialCall("social.lookup", { handle: value }).then((hit) => live && setFound(hit));
    return () => {
      live = false;
    };
  }, [handle]);
  const card = mixOklch(tk.c.foreground, tk.dark ? 5 : 3.5, "transparent");
  return (
    <Dialog id="messages-add-friend" open={nav.addFriendOpen} onOpenChange={(open) => messagesNav.setAddFriendOpen(open)} size="sm" fit label={t("messages.addFriend.title")}>
      <DialogHeader>
        <DialogTitle>{t("messages.addFriend.title")}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <col w="full" px={24} pb={24} gap={18}>
        <col w="full" gap={8}>
          <text {...LABEL} color={tk.c.textStrong}>
            {t("messages.addFriend.byHandle")}
          </text>
          <TextField id="messages-add-friend-handle" value={handle} placeholder={t("messages.addFriend.handlePlaceholder")} label={t("messages.addFriend.byHandle")} hideLabel autoFocus onValueChange={setHandle} />
          {found ? (
            <row w="full" gap={10} align="center" py={8} px={10} radius={radius.xl} fill={card}>
              <PersonAvatar id={found.id} name={found.name} size={32} />
              <col grow={1} minW={0}>
                <text {...NAME} color={tk.c.textStrong} nowrap truncate>
                  {found.name}
                </text>
                <text {...BODY} color={tk.c.textWeak} nowrap>
                  {`@${found.handle}`}
                </text>
              </col>
              <Button id="messages-add-friend-send" variant="primary" size="sm" icon={MessagesIcons.UserPlus} onPress={() => void socialCall("social.requestFriend", { personId: found.id })}>
                {t("messages.addFriend.send")}
              </Button>
            </row>
          ) : found === null ? (
            <text {...BODY} color={tk.c.textWeak}>
              {t("messages.addFriend.notFound")}
            </text>
          ) : null}
        </col>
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
        {inbox && inbox.outgoingRequests.length > 0 ? (
          <col w="full" gap={6}>
            {inbox.outgoingRequests.map((r) => (
              <row key={r.id} w="full" gap={10} align="center">
                <PersonAvatar id={r.id} name={r.name} size={24} />
                <text {...BODY} color={tk.c.textWeak} grow={1} nowrap truncate>
                  {t("messages.addFriend.pending", { name: r.name })}
                </text>
              </row>
            ))}
          </col>
        ) : null}
      </col>
    </Dialog>
  );
}