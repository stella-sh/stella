import { memo, useMemo } from "react";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { markdownStyle, useCodeActions, type ChatText } from "../../kit";
import { derive, mixOklch, useTokens, type Tokens } from "../../theme";
import { rune } from "../../chat/engine";
import { messagesLinks } from "./messages-links";
import { peopleMarkdown, personLink } from "./people-text";

const INVITE_LINK = /^https?:\/\/(?:www\.)?stella\.sh\/i\/[\w-]+/u;

/** Opens a link from someone's message: an invite in Messages, a web or mail link through the system, anything else not at all. */
export function openPersonLink(href: string): void {
  const link = personLink(href);
  if (!link) return;
  if (link.kind === "mail") void rune().shell.openExternal(link.href);
  else if (INVITE_LINK.test(link.href)) messagesLinks.openInvite(link.href);
  else openExternalUrl(link.href);
}

/** Quotes get a bar that shows on a bubble; in your own bubble the accent would vanish into the fill, so links take the bubble's text colour, underlined. */
const peopleMdStyle = (t: Tokens, chat: ChatText, mine: boolean) =>
  derive(t, `messages-people-md:${chat.size}:${chat.color ?? ""}:${mine ? 1 : 0}`, (t) => {
    const base = markdownStyle(t, chat, false);
    const ink = mine && chat.color ? chat.color : t.c.foreground;
    const quote = [mixOklch(ink, t.dark ? 35 : 28, "transparent"), 2.5, 12, mine && chat.color ? mixOklch(chat.color, 80, "transparent") : t.c.textWeak] as typeof base.quote;
    if (!mine || !chat.color) return { ...base, quote };
    return { ...base, quote, link: chat.color, linkHover: chat.color, linkUnderline: mixOklch(chat.color, 60, "transparent"), inlineCodeBg: mixOklch(chat.color, 14, "transparent"), inlineCodeText: chat.color };
  });

/**
 * A person's message text with its formatting: never Stella's own chat Markdown (no file links, no other schemes, no
 * images, nothing fetched). `emotes` maps `:name:` to a picture file already on this computer.
 */
export const PeopleMarkdown = memo(function PeopleMarkdown({ id, text, chat, mine = false, emotes }: { id: string; text: string; chat: ChatText; mine?: boolean; emotes?: Record<string, string> }) {
  const t = useTokens();
  const code = useCodeActions();
  const source = useMemo(() => peopleMarkdown(text), [text]);
  const style = peopleMdStyle(t, chat, mine);
  const mdStyle = useMemo(() => code.withCopied(style), [code.withCopied, style]);
  return <markdown id={id} src={source} selectable wrapAnywhere mdStyle={mdStyle} emotes={emotes} onLink={openPersonLink} onCodeAction={code.onCodeAction} w="fit" maxW="full" />;
});