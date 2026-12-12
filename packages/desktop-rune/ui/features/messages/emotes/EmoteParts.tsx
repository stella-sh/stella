import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SocialMessage, SocialReaction } from "@stella/contracts/backend/social";
import { emoteNamesIn, SOCIAL_EMOTE_IN_TEXT, SOCIAL_EMOTE_LIMITS, suggestEmoteName, type SocialEmoteDraft } from "@stella/contracts/backend/social-emotes";
import { useT } from "@/shared/i18n";
import { isMobileRuneHost } from "@/platform/capabilities";
import { translateNow } from "@/shared/i18n/active-translator";
import { Button, IconButton, Icons, MenuItem, MenuSeparator, showToast } from "../../../kit";
import { chromeGlass } from "../../../shell/glass";
import { fontSize, look, mixOklch, radius, useTokens } from "../../../theme";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { socialCall, useSocialInboxValue } from "../social-source";
import { messageDialogs } from "../MessageDialogs";
import { MessagesIcons } from "../icons";
import { PeopleMarkdown } from "../PeopleMarkdown";
import { refreshTeamEmotes, useCommunityOf, useEmoteFiles, useMessageEmotes, useMyEmotes, useTeamEmotes } from "./emotes-store";
import { useChatSurfaceLook } from "../../../chat/chat-text";
import { readableFlags } from "../emoji/flags";

const JUMBO = 48;
const JUMBO_MAX = 12;
const MAKER_SLOT = 112;
const SMALL = look(fontSize.sm, 400, { lh: 1.35 });
const FIELD = look(fontSize.base, 400, { lh: 1.45 });

/** One emote picture, `size` tall. */
export function EmoteGlyph({ url, size, label }: { url: string; size: number; label?: string }) {
  return <image src={url} w={size} h={size} fit="contain" shrink={false} {...(label ? { role: "img", label } : {})} />;
}

/**
 * A message's text when it uses emotes: only emotes draw large, as chat apps do; otherwise each `:name:` draws one line
 * tall inside the text. Until the pictures are on disk (or when none draws) it shows the usual text.
 */
export const EmoteMessageText = memo(function EmoteMessageText({ m, color, mine, communityId, fallback }: { m: SocialMessage; color: string; mine: boolean; communityId: string | null; fallback: React.ReactNode }) {
  const emotes = useMessageEmotes(m.emotes, communityId);
  const used = useMemo(() => (emotes ? emoteNamesIn(m.text).filter((name) => emotes[name]) : []), [emotes, m.text]);
  const drawn = useMemo(() => (used.length && emotes ? Object.fromEntries(used.map((name) => [name, emotes[name]!])) : null), [used, emotes]);
  const files = useEmoteFiles(drawn);
  const jumbo = useMemo(() => {
    if (!drawn) return null;
    const parts = m.text.trim().split(/\s+/u);
    if (parts.length > JUMBO_MAX) return null;
    const names = parts.map((part) => /^:([a-z0-9_]{2,32}):$/u.exec(part)?.[1]);
    return names.every((name) => name && drawn[name]) ? (names as string[]) : null;
  }, [drawn, m.text]);
  const look = useChatSurfaceLook().markdown;
  const chat = useMemo(() => ({ ...look, color }), [look, color]);
  if (!drawn) return <>{fallback}</>;
  if (jumbo) {
    return (
      <row gap={4} wrap align="center" py={2}>
        {jumbo.map((name, i) => (
          <EmoteGlyph key={`${name}-${i}`} url={drawn[name]!} size={JUMBO} label={`:${name}:`} />
        ))}
      </row>
    );
  }
  if (!files) return <>{fallback}</>;
  return <PeopleMarkdown id={`social-emotes:${m.id}:${m.editedAt ?? 0}`} text={m.text} chat={chat} mine={mine} emotes={files} />;
});

/** A reaction's glyph: the emote's picture when the message knows it, else the emoji (or `:name:`) as text. */
export function ReactionGlyph({ reaction, communityId }: { reaction: SocialReaction; communityId: string | null }) {
  const team = useTeamEmotes(communityId);
  const emote = reaction.emote && !team?.removed.includes(reaction.emote.url) ? reaction.emote : null;
  const tk = useTokens();
  if (emote) return <EmoteGlyph url={emote.url} size={18} label={`:${emote.name}:`} />;
  if (reaction.emote) return <text size={fontSize.base} lineHeight={16}>{`:${reaction.emote.name}:`}</text>;
  const shown = readableFlags(reaction.emoji);
  if (shown !== reaction.emoji) {
    return (
      <text size={fontSize.xs} weight={600} lineHeight={16} color={tk.c.textStrong} label={reaction.emoji}>
        {shown}
      </text>
    );
  }
  return (
    <text size={fontSize.base} lineHeight={16}>
      {reaction.emoji}
    </text>
  );
}

/** Every emote a message shows, its text's and its reactions', once per picture, without pictures this Team removed. */
function useEmotesShown(m: SocialMessage, communityId: string | null): Array<{ name: string; url: string }> {
  const inline = useMessageEmotes(m.emotes, communityId);
  const team = useTeamEmotes(communityId);
  return useMemo(() => {
    const removed = new Set(team?.removed ?? []);
    const out: Array<{ name: string; url: string }> = [];
    const seen = new Set<string>();
    for (const [name, url] of [...Object.entries(inline ?? {}), ...m.reactions.flatMap((r) => (r.emote ? [[r.emote.name, r.emote.url] as const] : []))]) {
      if (seen.has(url) || removed.has(url)) continue;
      seen.add(url);
      out.push({ name, url });
    }
    return out;
  }, [inline, m.reactions, team]);
}

/** Menu items for the emotes a message draws: add one to yours or to this Team, a Team admin's removal, and reporting one. */
export function EmoteMessageMenuItems({ m, conversationId }: { m: SocialMessage; conversationId: string }) {
  const t = useT();
  const communityId = useCommunityOf(conversationId);
  const mine = useMyEmotes();
  const team = useTeamEmotes(communityId);
  const shown = useEmotesShown(m, communityId);
  if (shown.length === 0) return null;
  const mineByUrl = new Map(mine.map((e) => [e.url, e]));
  const teamUrls = new Set((team?.emotes ?? []).map((e) => e.url));
  const items = shown.slice(0, 4);
  // Two people's same-named emotes are two entries; their ids stay apart by their place.
  const idOf = (name: string, i: number) => (items.filter((e) => e.name === name).length > 1 ? `${name}-${i + 1}` : name);
  return (
    <>
      <MenuSeparator />
      {items.map(({ name: shownName, url }, i) => {
        const own = mineByUrl.get(url);
        const name = shownName;
        const key = idOf(name, i);
        return (
          <MenuItemGroup key={url}>
            {own ? null : (
              <MenuItem id={`messages-emote-add-${key}`} icon={Icons.stella.Plus} onSelect={() => void addToMine(name, url)}>
                {t("messages.emotes.addToMine", { name: `:${name}:` })}
              </MenuItem>
            )}
            {communityId && own && !teamUrls.has(url) ? (
              <MenuItem id={`messages-emote-team-${key}`} icon={Icons.stella.Plus} onSelect={() => void addToTeam(communityId, own.id, name)}>
                {t("messages.emotes.addToTeam", { name: `:${name}:` })}
              </MenuItem>
            ) : null}
            {communityId && team?.canRemove && teamUrls.has(url) ? (
              <MenuItem id={`messages-emote-remove-${key}`} icon={Icons.stella.Trash2} destructive onSelect={() => void removeFromTeam(communityId, team.emotes.find((e) => e.url === url)?.name ?? name)}>
                {t("messages.emotes.removeFromTeam", { name: `:${name}:` })}
              </MenuItem>
            ) : null}
            {own ? null : (
              <MenuItem
                id={`messages-emote-report-${key}`}
                icon={MessagesIcons.Flag}
                destructive
                onSelect={() => {
                  const pictureId = url.slice(url.lastIndexOf("/") + 1);
                  messageDialogs.open({ kind: "report", target: { kind: "emote", pictureId, conversationId }, name: `:${name}:` });
                }}
              >
                {t("messages.emotes.report", { name: `:${name}:` })}
              </MenuItem>
            )}
          </MenuItemGroup>
        );
      })}
    </>
  );
}

function MenuItemGroup({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

async function addToMine(name: string, url: string) {
  try {
    const kept = await socialCall("social.addEmote", { url, name });
    showToast(translateNow("messages.emotes.added", { name: `:${kept.name}:` }));
  } catch (error) {
    showToast(error instanceof Error && error.message ? error.message : translateNow("messages.failed"));
  }
}

export async function addToTeam(communityId: string, emoteId: string, name: string) {
  try {
    await socialCall("social.addTeamEmote", { communityId, emoteId });
    await refreshTeamEmotes(communityId, true);
    showToast(translateNow("messages.emotes.addedToTeam", { name: `:${name}:` }));
  } catch (error) {
    showToast(error instanceof Error && error.message ? error.message : translateNow("messages.failed"));
  }
}

async function removeFromTeam(communityId: string, name: string) {
  try {
    await socialCall("social.removeTeamEmote", { communityId, name });
    await refreshTeamEmotes(communityId, true);
  } catch (error) {
    showToast(error instanceof Error && error.message ? error.message : translateNow("messages.failed"));
  }
}

type Making = { state: "idle" } | { state: "making"; prompt: string; startedAt: number } | { state: "ready"; prompt: string; draft: SocialEmoteDraft; ms: number } | { state: "failed"; prompt: string; message: string };

/**
 * "Make an emote": type what you want, Enter, and it appears in the slot a few seconds later. The name field is ready
 * while it forms, so Keep is one more Enter; Again makes another from the same words.
 */
export function EmoteMaker({ id, initialPrompt, communityId, onKept, onBack }: { id: string; initialPrompt: string; communityId: string | null; onKept: (shortcode: string) => void; onBack: () => void }) {
  const t = useT();
  const tk = useTokens();
  const subscriber = useSocialInboxValue((inbox) => inbox?.subscriber);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [name, setName] = useState(() => (initialPrompt ? suggestEmoteName(initialPrompt) : ""));
  const [named, setNamed] = useState(false);
  const [making, setMaking] = useState<Making>({ state: "idle" });
  const [keeping, setKeeping] = useState(false);
  const run = useRef(0);
  const make = useCallback(
    (words: string) => {
      const text = words.trim().slice(0, SOCIAL_EMOTE_LIMITS.promptMaxChars);
      if (!text || subscriber === false) return;
      const mine = ++run.current;
      const startedAt = Date.now();
      setMaking({ state: "making", prompt: text, startedAt });
      if (!named) setName(suggestEmoteName(text));
      socialCall("social.makeEmote", { prompt: text })
        .then((draft) => {
          if (run.current !== mine) return;
          setMaking({ state: "ready", prompt: text, draft, ms: Date.now() - startedAt });
          if (!named) setName(draft.name);
        })
        .catch((error: unknown) => {
          if (run.current !== mine) return;
          const reason = (error as { reason?: string })?.reason;
          if (reason === "usage_limit") {
            setMaking({ state: "failed", prompt: text, message: t("messages.emotes.needCredit") });
            planUsageDialog.open();
            return;
          }
          setMaking({ state: "failed", prompt: text, message: error instanceof Error && error.message ? error.message : t("messages.emotes.failed") });
        });
    },
    [named, subscriber, t],
  );
  const keep = useCallback(() => {
    if (making.state !== "ready" || keeping) return;
    setKeeping(true);
    socialCall("social.keepEmote", { draftId: making.draft.draftId, name: name || making.draft.name })
      .then((emote) => {
        if (communityId) void refreshTeamEmotes(communityId);
        onKept(`:${emote.name}:`);
      })
      .catch((error: unknown) => showToast(error instanceof Error && error.message ? error.message : t("messages.failed")))
      .finally(() => setKeeping(false));
  }, [making, keeping, name, communityId, onKept, t]);
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !initialPrompt.trim()) return;
    started.current = true;
    make(initialPrompt);
  }, [initialPrompt, make]);
  const onPromptSubmit = () => {
    if (making.state === "ready" && making.prompt === prompt.trim()) keep();
    else if (making.state !== "making" || making.prompt !== prompt.trim()) make(prompt);
  };
  const busy = making.state === "making";
  const shownName = name ? `:${name}:` : "";
  return (
    <col id={id} w="full" px={12} pt={10} pb={12} gap={10}>
      <row w="full" gap={6} align="center">
        <IconButton id={`${id}-back`} icon={Icons.stella.ChevronLeft ?? Icons.stella.X} label={t("messages.emotes.back")} size="sm" onPress={onBack} />
        <row grow={1} minW={0} h={34} px={10} align="center" radius={radius.lg} fill={mixOklch(tk.c.foreground, tk.dark ? 7 : 4, "transparent")} border={tk.c.borderWeak}>
          <input id={`${id}-prompt`} value={prompt} placeholder={t("messages.emotes.describe")} placeholderColor={tk.c.textWeaker} label={t("messages.emotes.make")} {...FIELD} color={tk.c.textStrong} grow={1} shrink minW={0} autoFocus enter="none" onInput={setPrompt} onSubmit={onPromptSubmit} />
        </row>
      </row>
      <row w="full" gap={12} align="center">
        <box id={`${id}-slot`} w={MAKER_SLOT} h={MAKER_SLOT} center radius={radius.xl} fill={mixOklch(tk.c.foreground, tk.dark ? 6 : 3, "transparent")} shrink={false}>
          {making.state === "ready" ? (
            <image src={making.draft.preview} w={MAKER_SLOT - 16} h={MAKER_SLOT - 16} fit="contain" enter={{ opacity: 0, scale: 0.6, dur: 0.35, bounce: 0.25 }} />
          ) : making.state === "making" ? (
            <box w={MAKER_SLOT - 28} h={MAKER_SLOT - 28} radius={radius.full} fill={mixOklch(tk.c.primary, 22, "transparent")} loop={{ kind: "opacity", period: 1.1, low: 0.25, high: 0.9, essential: true }} />
          ) : (
            <text size={fontSize["4xl"]} lineHeight={36} color={tk.c.textWeaker}>
              {"\u2728"}
            </text>
          )}
        </box>
        <col grow={1} minW={0} gap={8}>
          {subscriber === false && making.state !== "ready" ? (
            <>
              <text {...SMALL} color={tk.c.textWeak}>{t("messages.emotes.planRequired")}</text>
              <Button id={`${id}-plans`} size="sm" variant="secondary" onPress={() => planUsageDialog.openPlans()}>{t("messages.seePlans")}</Button>
            </>
          ) : (
            <>
              {making.state === "failed" ? (
                <text {...SMALL} color={tk.c.danger ?? tk.c.textWeak} maxLines={3} truncate>
                  {making.message}
                </text>
              ) : (
                <text {...SMALL} color={tk.c.textWeak} maxLines={2} truncate>
                  {busy ? t("messages.emotes.making") : making.state === "ready" ? t(isMobileRuneHost() ? "messages.emotes.readyTap" : "messages.emotes.ready") : t("messages.emotes.usesCredit")}
                </text>
              )}
              <row h={30} px={8} align="center" radius={radius.md} border={tk.c.borderWeak}>
                <input
                  id={`${id}-name`}
                  value={shownName}
                  placeholder=":name:"
                  placeholderColor={tk.c.textWeaker}
                  label={t("messages.emotes.name")}
                  {...FIELD}
                  color={tk.c.textStrong}
                  grow={1}
                  shrink
                  minW={0}
                  enter="none"
                  onInput={(value: string) => {
                    setNamed(true);
                    setName(value.toLowerCase().replace(/[^a-z0-9_]/gu, ""));
                  }}
                  onSubmit={keep}
                />
              </row>
              <row gap={6}>
                <Button id={`${id}-again`} size="sm" variant="secondary" disabled={subscriber === false || busy || !prompt.trim()} onPress={() => make(prompt)}>
                  {t("messages.emotes.again")}
                </Button>
                <Button id={`${id}-keep`} size="sm" disabled={making.state !== "ready" || keeping || name.length < 2} onPress={keep}>
                  {t("messages.emotes.keep")}
                </Button>
              </row>
            </>
          )}
        </col>
      </row>
    </col>
  );
}

export const COLON_AT_END = /(^|\s):([a-z0-9_]{1,32})$/u;

export type ColonChoice = { key: string; label: string; insert: string; url?: string; glyph?: string; make?: string };

/** The composer's `:` menu: the viewer's emotes, then this Team's, then standard emoji; "Make an emote" when nothing matches. */
export function colonChoices(message: string, emotes: Array<{ name: string; url: string }>, standard: (q: string) => Array<{ glyph: string; name: string }>): ColonChoice[] {
  const match = COLON_AT_END.exec(message);
  if (!match) return [];
  const q = match[2]!;
  if (q.length < 2) return [];
  const found: ColonChoice[] = emotes.filter((e) => e.name.includes(q)).sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q))).slice(0, 6).map((e) => ({ key: `e:${e.name}`, label: `:${e.name}:`, insert: `:${e.name}: `, url: e.url }));
  for (const s of standard(q).slice(0, 6 - Math.min(found.length, 4))) found.push({ key: `s:${s.glyph}`, label: s.name, insert: `${s.glyph} `, glyph: s.glyph });
  if (found.length === 0) found.push({ key: "make", label: q.replace(/_/gu, " "), insert: "", make: q.replace(/_/gu, " ") });
  return found;
}

export function replaceColonQuery(message: string, insert: string): string {
  return message.replace(COLON_AT_END, (_m, lead: string) => `${lead}${insert}`);
}

export function ColonSuggestions({ choices, active, onPick, maxW }: { choices: ColonChoice[]; active: number; onPick: (choice: ColonChoice) => void; maxW: number }) {
  const t = useT();
  const tk = useTokens();
  if (choices.length === 0) return null;
  const hover = mixOklch(tk.c.foreground, tk.dark ? 9 : 5, "transparent");
  const glass = chromeGlass(tk).composer;
  return (
    <col id="messages-colon" w="full" maxW={maxW} selfAlign="center" mb={6} pad={4} gap={1} radius={radius.xl} fill={glass.fill} border={glass.border}>
      {choices.map((c, i) => (
        <row key={c.key} id={`messages-colon-${c.key}`} role="button" focusable w="full" h={34} px={8} gap={10} align="center" radius={radius.lg} fill={i === active ? hover : "transparent"} hover={hover} onPress={() => onPick(c)}>
          {c.url ? <EmoteGlyph url={c.url} size={24} /> : c.glyph ? <text size={fontSize["2xl"]} lineHeight={24}>{c.glyph}</text> : <text size={fontSize.xl} lineHeight={24}>{"\u2728"}</text>}
          <text {...look(fontSize.base, 500)} color={tk.c.textStrong} nowrap truncate grow={1} shrink minW={0}>
            {c.make ? t("messages.emotes.makeFrom", { prompt: c.label }) : c.label}
          </text>
        </row>
      ))}
    </col>
  );
}

export { SOCIAL_EMOTE_IN_TEXT };