import { fmt } from "@/i18n/format";
import type { Messages } from "@/i18n/messages/en";
import type { SocialPublicInvite } from "@stella/contracts/backend/social";

type ShownInvite = Extract<SocialPublicInvite, { status: "ok" }>;

/** "Mira invited you to Harbor Design Co. on Stella": the link preview's title. */
export const inviteHeadline = (m: Messages["invite"], invite: ShownInvite): string => {
  const name = invite.from.name;
  if (invite.kind === "friend") return fmt(m.meta.friend, { name });
  if (invite.kind === "team") return fmt(m.meta.team, { name, team: invite.team.name });
  return invite.group.title ? fmt(m.meta.group, { name, group: invite.group.title }) : fmt(m.meta.groupUntitled, { name });
};

/** "14 members", in the visitor's language. */
export const memberCountText = (m: Messages["invite"], locale: string, count: number): string =>
  fmt(new Intl.PluralRules(locale).select(count) === "one" ? m.members.one : m.members.other, {
    count: new Intl.NumberFormat(locale).format(count),
  });

const HUES = ["#3493d9", "#7449c5", "#be57a4", "#00a2c7", "#4878db", "#c9733a", "#2f9e6e", "#b85a5a"];

/** The flat colour behind someone's initials, as Stella's Messages picks it. */
export const hueOf = (seed: string): string => {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return HUES[h % HUES.length]!;
};

export const initialsOf = (name: string): string => {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  const first = [...(parts[0] ?? "?")][0] ?? "?";
  const last = parts.length > 1 ? ([...(parts[parts.length - 1] ?? "")][0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
};