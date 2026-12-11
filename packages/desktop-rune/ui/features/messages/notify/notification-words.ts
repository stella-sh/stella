import type { SocialCommunity, SocialContact, SocialConversation, SocialMessagePreview, SocialPerson } from "@stella/contracts/backend/social";
import { groupTitleInText, looksLikeStella } from "../person-name";
import { peoplePlainText } from "../people-text";
import { attachmentPreview } from "../attachment-name";

type Translate = (key: string, params?: Record<string, string>) => string;

/** OS notifications are plain text: control characters and direction overrides could disguise who wrote it, so they go. */
const UNSAFE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

export const plainLine = (text: string): string => text.replace(UNSAFE, " ").replace(/\s+/gu, " ").trim();

const handlePattern = (handle: string) => new RegExp(`(^|[^\\w@])@${handle.replace(/[^a-z0-9_]/giu, "")}(?![\\w])`, "iu");

/** Whether a preview's text @mentions this person (or everyone). */
export const previewMentions = (text: string, handle: string | undefined): boolean =>
  /(^|[^\w@])@everyone(?![\w])/iu.test(text) || (handle ? handlePattern(handle).test(text) : false);

export type NotifyWords = { title: string; body: string };

/**
 * A notification's words: who wrote it (the viewer's nickname for them when there is one), where (group, or channel and
 * team), and the message preview. A name that reads like Stella always carries its @handle; when that handle can't be
 * learned the notification names only the place, never the look-alike name alone.
 */
export function notificationWords(input: {
  conversation: SocialConversation;
  last: SocialMessagePreview;
  team: SocialCommunity | undefined;
  contact: SocialContact | undefined;
  author: Pick<SocialPerson, "name" | "handle"> | undefined;
  t: Translate;
  tPlural: (key: string, count: number) => string;
}): NotifyWords | null {
  const { conversation, last, team, contact, author, t, tPlural } = input;
  const body = plainLine(last.attachments ? attachmentPreview(last.attachments, { photo: t("messages.photo"), files: (count) => tPlural("messages.search.attachments", count) }) : peoplePlainText(last.text));
  if (!body) return null;
  const ownName = plainLine(conversation.kind === "dm" ? (conversation.peer?.name ?? author?.name ?? last.authorName) : (author?.name ?? last.authorName));
  const shown = plainLine(conversation.kind === "dm" ? conversation.title : (contact?.nickname ?? ownName));
  const handle = conversation.kind === "dm" ? (conversation.peer?.handle ?? author?.handle) : (author?.handle ?? contact?.handle);
  const guarded = looksLikeStella(ownName) || looksLikeStella(shown);
  const name = guarded ? (handle ? t("messages.notify.withHandle", { name: shown || ownName, handle }) : null) : shown || ownName;
  const where = conversation.kind === "group" ? groupTitleInText(plainLine(conversation.title), t("messages.list.groupTag")) : plainLine(conversation.title);
  if (conversation.kind === "dm") return name ? { title: name, body } : null;
  if (conversation.kind === "group") {
    return { title: name ? t("messages.notify.groupTitle", { name, group: where }) : where, body };
  }
  const teamName = plainLine(team?.name ?? "");
  const channel = teamName ? t("messages.notify.channelPlace", { channel: where, team: teamName }) : t("messages.notify.channelOnly", { channel: where });
  return { title: name ? t("messages.notify.channelTitle", { name, place: channel }) : channel, body };
}