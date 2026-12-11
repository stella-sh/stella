import { memo, useEffect, useMemo, useState } from "react";
import type { SocialContact, SocialInbox } from "@stella/contracts/backend/social";
import type { InputKeyEvent } from "../../../../host/rune-jsx/props";
import { useT, useTPlural } from "@/shared/i18n";
import { Icon, Icons, Keybind, Scrim } from "../../../kit";
import { MENU_GLASS_RADIUS, menuGlass } from "../../../kit/menu-glass";
import { fontSize, layer, look, mixOklch, radius, useTokens } from "../../../theme";
import { rune } from "../../../chat/engine";
import { useWindowKeys } from "../../../shell/window-keys";
import { Badge, useMessagesReady } from "../ConversationList";
import { StellaCharacter } from "../../../kit/StellaCharacter";
import { ChannelGlyph, GroupAvatar, PersonAvatar, TeamAvatar } from "../PersonAvatar";
import { messagesNav, useMessagesNav } from "../messages-nav";
import { socialCall, useSocialContacts, useSocialInbox } from "../social-source";
import { messagesPanel, useMessagesPanel, SWITCHER_CHORD } from "./panel-store";
import { titleRuns } from "./hit-text";
import { handleText } from "../person-name";

const FIELD_ID = "messages-switcher-field";
const FIELD_KEYS = ["ArrowUp", "ArrowDown", "Enter", "Escape", "Tab"];
const PANEL_W = 580;
const ROW_H = 44;
const MAX_ROWS = 9;
const RECENT_MAX = 12;
const RESULT_MAX = 40;
const IS_MAC = process.platform === "darwin";
const MOD = IS_MAC ? "⌘" : "Ctrl";
const FIELD = look(fontSize.lg, 400, { lh: 1.35, em: -0.01 });
const TITLE = look(fontSize.md, 500, { lh: 1.3, em: -0.006 });
const SUB = look(fontSize.sm, 400, { lh: 1.3 });
const SECTION = look(fontSize.xs, 600, { lh: 1.3, em: 0.01 });
const HINT = look(fontSize.xs, 400, { lh: 1.3 });

type Item = {
  key: string;
  kind: "stella" | "dm" | "group" | "channel" | "team" | "person";
  title: string;
  sub: string;
  handle: string | null;
  nickname: string | null;
  conversationId: string | null;
  personId: string | null;
  avatar: { id: string; name: string; src: string | null; presence?: "online" | "idle" | "offline" } | null;
  isPrivate: boolean;
  unread: number;
  mentioned: boolean;
  quiet: boolean;
  sortAt: number;
};

const words = (s: string) => s.toLowerCase().split(/[\s_\-.]+/u).filter(Boolean);

const isSubsequence = (needle: string, hay: string) => {
  let i = 0;
  for (const ch of hay) if (ch === needle[i]) i += 1;
  return i === needle.length;
};

function scoreOf(item: Item, raw: string): number {
  const q = raw.toLowerCase();
  const title = item.title.toLowerCase();
  const handle = item.handle?.toLowerCase() ?? "";
  const nickname = item.nickname?.toLowerCase() ?? "";
  if (title === q || handle === q || nickname === q) return 120;
  if (title.startsWith(q)) return 100;
  if (nickname.startsWith(q)) return 95;
  if (handle.startsWith(q)) return 90;
  if (words(item.title).some((w) => w.startsWith(q))) return 80;
  if (q.length < 2) return -1;
  if (title.includes(q)) return 60;
  if (handle.includes(q) || nickname.includes(q)) return 50;
  if (q.length >= 2 && isSubsequence(q, title.replace(/\s+/gu, ""))) return 25;
  return -1;
}

function buildItems(inbox: SocialInbox, friends: SocialContact[], tPlural: ReturnType<typeof useTPlural>): Item[] {
  const items: Item[] = [{ key: "stella", kind: "stella", title: "Stella", sub: "", handle: null, nickname: null, conversationId: null, personId: null, avatar: null, isPrivate: false, unread: 0, mentioned: false, quiet: false, sortAt: Number.MAX_SAFE_INTEGER }];
  const dmPeople = new Set<string>();
  for (const c of inbox.conversations) {
    if (c.kind === "dm" && c.peer) dmPeople.add(c.peer.id);
    const friend = c.peer ? friends.find((f) => f.id === c.peer!.id) : undefined;
    items.push({
      key: c.id,
      kind: c.kind === "group" ? "group" : "dm",
      title: c.title,
      sub: c.kind === "group" ? tPlural("messages.members", c.memberCount) : c.peer ? handleText(c.peer.handle) : "",
      handle: c.peer?.handle ?? null,
      nickname: friend?.nickname ?? null,
      conversationId: c.id,
      personId: c.peer?.id ?? null,
      avatar: c.kind === "group" ? { id: c.id, name: c.title, src: c.avatarUrl } : { id: c.peer?.id ?? c.id, name: c.title, src: c.avatarUrl, presence: c.peer?.presence },
      isPrivate: false,
      unread: c.notify === "none" ? 0 : c.unread,
      mentioned: c.mentioned,
      quiet: c.notify !== "all",
      sortAt: c.sortAt,
    });
  }
  for (const team of inbox.communities) {
    const general = team.channels.find((c) => c.title === "general") ?? team.channels[0];
    items.push({
      key: `team:${team.id}`,
      kind: "team",
      title: team.name,
      sub: tPlural("messages.members", team.memberCount),
      handle: null,
      nickname: null,
      conversationId: general?.id ?? null,
      personId: null,
      avatar: { id: team.id, name: team.name, src: team.iconUrl },
      isPrivate: false,
      unread: 0,
      mentioned: false,
      quiet: true,
      sortAt: Math.max(0, ...team.channels.map((c) => c.sortAt)),
    });
    for (const c of team.channels) {
      items.push({
        key: c.id,
        kind: "channel",
        title: c.title,
        sub: team.name,
        handle: null,
        nickname: null,
        conversationId: c.id,
        personId: null,
        avatar: null,
        isPrivate: c.private,
        unread: c.notify === "none" ? 0 : c.unread,
        mentioned: c.mentioned,
        quiet: c.notify !== "all",
        sortAt: c.sortAt,
      });
    }
  }
  for (const f of friends) {
    if (f.relation !== "friend" || dmPeople.has(f.id)) continue;
    items.push({
      key: `person:${f.id}`,
      kind: "person",
      title: f.nickname || f.name,
      sub: f.nickname ? `${f.name} · ${handleText(f.handle)}` : handleText(f.handle),
      handle: f.handle,
      nickname: f.nickname,
      conversationId: f.dmConversationId,
      personId: f.id,
      avatar: { id: f.id, name: f.name, src: f.avatarUrl, presence: f.presence },
      isPrivate: false,
      unread: 0,
      mentioned: false,
      quiet: true,
      sortAt: 0,
    });
  }
  return items;
}

function rank(items: Item[], query: string): Item[] {
  const trimmed = query.trim();
  const sigil = trimmed[0] === "@" || trimmed[0] === "#" ? trimmed[0] : null;
  const q = sigil ? trimmed.slice(1) : trimmed;
  const pool = sigil === "@" ? items.filter((i) => i.kind === "dm" || i.kind === "person") : sigil === "#" ? items.filter((i) => i.kind === "channel") : items;
  if (!q) {
    if (sigil) return [...pool].sort((a, b) => b.sortAt - a.sortAt || a.title.localeCompare(b.title)).slice(0, RESULT_MAX);
    return pool.filter((i) => i.kind !== "team" && i.kind !== "person" && i.sortAt > 0).sort((a, b) => b.sortAt - a.sortAt).slice(0, RECENT_MAX);
  }
  return pool
    .map((item) => ({ item, score: scoreOf(item, q) }))
    .filter((s) => s.score >= 0)
    .sort((a, b) => b.score - a.score || Number(b.item.mentioned) - Number(a.item.mentioned) || b.item.sortAt - a.item.sortAt || a.item.title.localeCompare(b.item.title))
    .slice(0, RESULT_MAX)
    .map((s) => s.item);
}

const rowId = (index: number) => `messages-switcher-row-${index}`;

function ItemIcon({ item }: { item: Item }) {
  const tk = useTokens();
  if (item.kind === "stella")
    return (
      <box w={28} h={28} center shrink={false}>
        <StellaCharacter size={24} state="idle" eyeColor={tk.c.surfaceBase} />
      </box>
    );
  if (item.kind === "channel")
    return (
      <box w={28} h={28} center radius={radius.lg} fill={mixOklch(tk.c.foreground, tk.dark ? 8 : 5, "transparent")} shrink={false}>
        <ChannelGlyph size={14} isPrivate={item.isPrivate} color={tk.c.textBase} />
      </box>
    );
  if (item.kind === "group") return <GroupAvatar size={28} src={item.avatar?.src} />;
  if (item.kind === "team") return <TeamAvatar id={item.avatar!.id} name={item.avatar!.name} src={item.avatar!.src} size={28} />;
  return <PersonAvatar id={item.avatar!.id} name={item.avatar!.name} src={item.avatar!.src} size={28} presence={item.avatar!.presence} ring={tk.c.overlayTop} />;
}

const SwitcherRow = memo(function SwitcherRow({ item, index, active, query, onHover, onPress }: { item: Item; index: number; active: boolean; query: string; onHover: () => void; onPress: () => void }) {
  const tk = useTokens();
  const g = menuGlass(tk);
  const strong = item.unread > 0 || item.mentioned;
  const q = query.trim().replace(/^[@#]/u, "");
  return (
    <row
      id={rowId(index)}
      role="option"
      selected={active}
      label={item.title}
      w="full"
      h={ROW_H}
      px={10}
      gap={12}
      align="center"
      radius={MENU_GLASS_RADIUS - 10}
      fill={active ? g.pill : undefined}
      onHover={(inside) => inside && onHover()}
      onPress={onPress}
    >
      <ItemIcon item={item} />
      <row grow={1} minW={0} gap={8} align="center">
        <text {...TITLE} weight={strong ? 600 : 500} spans={titleRuns(item.title, q, strong || active ? tk.c.textStrong : tk.c.textBase, tk.c.textStrong)} nowrap truncate shrink minW={0} />
        <text {...SUB} color={tk.c.textWeaker} nowrap truncate shrink minW={0}>
          {item.sub}
        </text>
      </row>
      {item.mentioned ? <Badge count={1} mention /> : <Badge count={item.unread} quiet={item.quiet} />}
    </row>
  );
});

/** Jump to Stella or any conversation, channel, team or friend by typing part of its name: Ctrl/⌘+J anywhere once Messages is set up (Ctrl/⌘+K stays Stella's own Search). */
export function QuickSwitcher() {
  const nav = useMessagesNav();
  const panel = useMessagesPanel();
  const ready = useMessagesReady();
  useWindowKeys([SWITCHER_CHORD], () => messagesPanel.setSwitcherOpen(!messagesPanel.get().switcherOpen), ready);
  useWindowKeys(
    ["mod+f", "mod+shift+f"],
    (e) => {
      const current = messagesNav.get();
      if (!current.open || !current.conversationId) return false;
      messagesPanel.openSearch({ scope: e.chord === "mod+f" ? "conversation" : "everywhere" });
    },
    ready && nav.open,
  );
  if (!panel.switcherOpen || !ready) return null;
  return <SwitcherSurface />;
}

function SwitcherSurface() {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const g = menuGlass(tk);
  const inbox = useSocialInbox();
  const contacts = useSocialContacts();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [opening, setOpening] = useState(false);
  const items = useMemo(() => (inbox ? buildItems(inbox, contacts?.friends ?? [], tPlural) : []), [inbox, contacts, tPlural]);
  const ranked = useMemo(() => rank(items, query), [items, query]);
  const trimmed = query.trim();
  const offerSearch = trimmed.length >= 2 && trimmed[0] !== "@" && trimmed[0] !== "#";
  const count = ranked.length + (offerSearch ? 1 : 0);
  const activeIndex = Math.min(active, Math.max(0, count - 1));
  useEffect(() => setActive(0), [query]);

  const close = () => messagesPanel.setSwitcherOpen(false);
  const choose = async (index: number) => {
    if (index === ranked.length && offerSearch) {
      const latest = inbox ? [...inbox.conversations].sort((a, b) => b.sortAt - a.sortAt)[0] : undefined;
      if (!messagesNav.get().conversationId && latest) messagesNav.select(latest.id);
      else messagesNav.open();
      messagesPanel.openSearch({ scope: "everywhere", query: trimmed });
      return;
    }
    const item = ranked[index];
    if (!item || opening) return;
    if (item.kind === "stella") {
      close();
      messagesNav.close();
      return;
    }
    if (item.conversationId) {
      close();
      messagesNav.select(item.conversationId);
      return;
    }
    if (item.personId) {
      setOpening(true);
      try {
        const r = await socialCall("social.openDm", { personId: item.personId });
        close();
        messagesNav.select(r.conversationId);
      } catch {
        setOpening(false);
      }
    }
  };

  const move = (delta: number) => {
    if (count === 0) return;
    const next = (activeIndex + delta + count) % count;
    setActive(next);
    void rune().scroll.intoView(rowId(next)).catch(() => {});
  };

  const onKey = (e: InputKeyEvent) => {
    if (e.key === "ArrowDown" || (e.key === "Tab" && !e.mods.shift)) move(1);
    else if (e.key === "ArrowUp" || e.key === "Tab") move(-1);
    else if (e.key === "Enter") void choose(activeIndex);
    else if (e.key === "Escape") close();
  };

  const recent = !trimmed;
  return (
    <>
      <Scrim id="messages-switcher-scrim" color={tk.c.scrim} raise={layer.dialog} />
      <col id="messages-switcher-layer" fixed inset={0} raise={layer.dialog + 1} align="center" px={16} onPress={close}>
        <box w={1} h="14%" shrink />
        <col
          id="messages-switcher"
          role="dialog"
          label={t("messages.search.switcher.label")}
          modal={{ clickOutside: true }}
          onDismiss={close}
          w={PANEL_W}
          maxW="100%"
          radius={MENU_GLASS_RADIUS}
          border={g.border}
          fx={g.fx}
          fill={g.fill}
          shadows={g.shadows}
          clip={MENU_GLASS_RADIUS}
          enter={{ opacity: 0, scale: 0.98, dur: 0.14 }}
          onPress={() => {}}
        >
          <row w="full" h={56} px={20} gap={12} align="center">
            <Icon icon={Icons.stella.Search} size={18} color={tk.c.textWeak} />
            <input
              id={FIELD_ID}
              value={query}
              placeholder={t("messages.search.switcher.placeholder")}
              placeholderColor={tk.c.textWeaker}
              label={t("messages.search.switcher.placeholder")}
              autoFocus
              {...FIELD}
              color={tk.c.textStrong}
              grow={1}
              shrink
              minW={0}
              keys={FIELD_KEYS}
              onKey={onKey}
              onInput={(v: string) => setQuery(v.slice(0, 100))}
            />
          </row>
          <box w="full" h={1} fill={tk.c.borderWeak} />
          <col id="messages-switcher-list" role="listbox" w="full" maxH={ROW_H * MAX_ROWS + 16 + (recent ? 30 : 0)} minH={0} shrink scrollY px={8} py={8}>
            {recent && ranked.length > 0 ? (
              <row w="full" h={30} px={10} align="center">
                <text {...SECTION} color={tk.c.textWeaker} nowrap>
                  {t("messages.search.switcher.recent")}
                </text>
              </row>
            ) : null}
            {ranked.map((item, index) => (
              <SwitcherRow key={item.key} item={item} index={index} active={index === activeIndex} query={query} onHover={() => setActive(index)} onPress={() => void choose(index)} />
            ))}
            {ranked.length === 0 && !offerSearch ? (
              <row w="full" h={ROW_H} px={10} align="center">
                <text {...SUB} color={tk.c.textWeak}>
                  {trimmed ? t("messages.search.switcher.none") : t("messages.search.switcher.emptyInbox")}
                </text>
              </row>
            ) : null}
            {offerSearch ? (
              <row
                id={rowId(ranked.length)}
                role="option"
                selected={activeIndex === ranked.length}
                label={t("messages.search.switcher.searchFor", { query: trimmed })}
                w="full"
                h={ROW_H}
                px={10}
                gap={12}
                align="center"
                radius={MENU_GLASS_RADIUS - 10}
                fill={activeIndex === ranked.length ? g.pill : undefined}
                onHover={(inside) => inside && setActive(ranked.length)}
                onPress={() => void choose(ranked.length)}
              >
                <box w={28} h={28} center shrink={false}>
                  <Icon icon={Icons.stella.Search} size={16} color={tk.c.textWeak} />
                </box>
                <text {...TITLE} color={tk.c.textBase} grow={1} minW={0} nowrap truncate>
                  {t("messages.search.switcher.searchFor", { query: trimmed })}
                </text>
                <Keybind keys={[MOD, "⇧", "F"]} />
              </row>
            ) : null}
          </col>
          <box w="full" h={1} fill={tk.c.borderWeak} />
          <row w="full" h={38} px={20} gap={18} align="center">
            <row gap={6} align="center">
              <row gap={3} align="center">
                <Keybind keys="↑" />
                <Keybind keys="↓" />
              </row>
              <text {...HINT} color={tk.c.textWeak}>
                {t("messages.search.switcher.hintMove")}
              </text>
            </row>
            <row gap={6} align="center">
              <Keybind keys="↵" />
              <text {...HINT} color={tk.c.textWeak}>
                {t("messages.search.switcher.hintOpen")}
              </text>
            </row>
            <row gap={6} align="center">
              <Keybind keys="@" />
              <text {...HINT} color={tk.c.textWeak}>
                {t("messages.search.switcher.hintPeople")}
              </text>
            </row>
            <row gap={6} align="center">
              <Keybind keys="#" />
              <text {...HINT} color={tk.c.textWeak}>
                {t("messages.search.switcher.hintChannels")}
              </text>
            </row>
            <box grow={1} />
            <row gap={6} align="center">
              <Keybind keys="Esc" />
              <text {...HINT} color={tk.c.textWeak}>
                {t("messages.search.switcher.hintClose")}
              </text>
            </row>
          </row>
        </col>
      </col>
    </>
  );
}