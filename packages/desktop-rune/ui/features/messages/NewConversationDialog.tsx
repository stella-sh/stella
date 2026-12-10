import { useMemo, useState, useSyncExternalStore } from "react";
import type { SocialPerson } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Dialog, DialogCloseButton, DialogHeader, DialogTitle, showToast, TextField } from "../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import { messagesNav } from "./messages-nav";
import { PersonAvatar } from "./PersonAvatar";
import { onMessagesAccountChange } from "./outbox";
import { socialCall, useSocialContacts } from "./social-source";
import { handleText } from "./person-name";

let isOpen = false;
const listeners = new Set<() => void>();
export const newConversation = {
  open: () => {
    isOpen = true;
    listeners.forEach((l) => l());
  },
  close: () => {
    isOpen = false;
    listeners.forEach((l) => l());
  },
};
onMessagesAccountChange(() => newConversation.close());
const useIsOpen = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => isOpen,
  );

/** Pick a friend to message. */
export function NewConversationDialog() {
  const t = useT();
  const open = useIsOpen();
  return (
    <Dialog id="messages-new-conversation" open={open} onOpenChange={(v) => !v && newConversation.close()} size="sm" fit label={t("messages.newConversation.title")}>
      <DialogHeader>
        <DialogTitle>{t("messages.newConversation.title")}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      {open ? <Picker /> : null}
    </Dialog>
  );
}

function Picker() {
  const t = useT();
  const tk = useTokens();
  const contacts = useSocialContacts();
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const friends = useMemo(() => {
    const all = contacts?.friends ?? [];
    const needle = q.trim().replace(/^@/u, "").toLowerCase();
    return (needle ? all.filter((f) => f.handle.includes(needle) || f.name.toLowerCase().includes(needle) || (f.nickname ?? "").toLowerCase().includes(needle)) : all).slice(0, 50);
  }, [contacts, q]);
  const pick = async (person: SocialPerson & { dmConversationId?: string | null }) => {
    if (person.dmConversationId) {
      newConversation.close();
      messagesNav.select(person.dmConversationId);
      return;
    }
    setBusy(person.id);
    try {
      const { conversationId } = await socialCall("social.openDm", { personId: person.id });
      newConversation.close();
      messagesNav.select(conversationId);
    } catch {
      showToast(t("messages.failed"));
    } finally {
      setBusy(null);
    }
  };
  return (
    <col w="full" gap={10} pt={4}>
      <TextField id="messages-new-conversation-search" value={q} onValueChange={setQ} placeholder={t("messages.newConversation.search")} autoFocus />
      <col w="full" maxH={360} scrollY gap={1}>
        {contacts && friends.length === 0 ? (
          <text {...look(fontSize.sm, 400, { lh: 1.4 })} color={tk.c.textWeak} pad={10}>
            {q ? t("messages.newConversation.none") : t("messages.newConversation.noFriends")}
          </text>
        ) : null}
        {friends.map((f) => (
          <row key={f.id} id={`messages-new-conversation-${f.handle}`} role="button" focusable w="full" h={44} px={8} gap={10} align="center" radius={radius.lg} opacity={busy && busy !== f.id ? 0.5 : 1} hover={mixOklch(tk.c.foreground, tk.dark ? 9 : 5, "transparent")} onPress={() => void pick(f)}>
            <PersonAvatar id={f.id} name={f.name} src={f.avatarUrl} size={30} presence={f.presence} />
            <col grow={1} minW={0}>
              <text {...look(fontSize.base, 550, { lh: 1.3 })} color={tk.c.textStrong} nowrap truncate>
                {f.nickname || f.name}
              </text>
              <text {...look(fontSize.xs, 400, { lh: 1.3 })} color={tk.c.textWeaker} nowrap>
                {handleText(f.handle)}
              </text>
            </col>
          </row>
        ))}
      </col>
    </col>
  );
}