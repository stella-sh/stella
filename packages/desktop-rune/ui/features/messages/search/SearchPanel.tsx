import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SocialConversation, SocialPerson, SocialSearchHit } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import type { InputKeyEvent } from "../../../../host/rune-jsx/props";
import { useT } from "@/shared/i18n";
import { Button, DropdownMenu, EmptyState, Icon, IconButton, Icons, MenuRadioItem, MenuSeparator, Segmented, WorkingDots, fieldEdge, fieldLook, FIELD_H, FIELD_RADIUS, FIELD_TEXT, type SegmentedItem } from "../../../kit";
import { fontSize, look, radius, useTokens } from "../../../theme";
import { rune } from "../../../chat/engine";
import { PersonAvatar } from "../PersonAvatar";
import { handleBesideName } from "../person-name";
import { socialCall, useSocialContacts, useSocialInbox } from "../social-source";
import { messagesPanel, useMessagesPanel, type SearchScope } from "./panel-store";
import { MessageCard, placesOf, type ConversationPlace } from "./MessageCard";
import { jumpToMessage, searchTerms } from "./hit-text";
import { onMessagesAccountChange } from "../outbox";

const FIELD_ID = "messages-search-field";
const RESULTS_ID = "messages-search-results";
const FIELD_KEYS = ["ArrowUp", "ArrowDown", "Enter", "Escape"];
const PAGE = 25;
const DEBOUNCE_MS = 220;
const FILTER = look(fontSize.sm, 500, { lh: 1.3 });
const NOTE = look(fontSize.sm, 400, { lh: 1.4 });

type Target = { conversationId?: string; communityId?: string };

type Results = {
  key: string;
  status: "loading" | "done" | "error";
  hits: SocialSearchHit[];
  people: Record<string, SocialPerson>;
  next: number | null;
  loadingMore: boolean;
};

let lastResults: Results | null = null;
let lastActive: { key: string; index: number } = { key: "", index: -1 };
onMessagesAccountChange(() => {
  lastResults = null;
  lastActive = { key: "", index: -1 };
});

const hitId = (hit: SocialSearchHit) => `messages-search-hit-${hit.conversationId.replace(/[^\w-]/gu, "_")}-${hit.message.seq}`;

function useSearchTarget(conversation: SocialConversation | null, scope: SearchScope): { scope: SearchScope; target: Target } {
  if (!conversation) return { scope: "everywhere", target: {} };
  if (scope === "conversation") return { scope, target: { conversationId: conversation.id } };
  if (scope === "team" && conversation.communityId) return { scope, target: { communityId: conversation.communityId } };
  if (scope === "team") return { scope: "conversation", target: { conversationId: conversation.id } };
  return { scope: "everywhere", target: {} };
}

function FromFilter({ target, scope, fromPersonId, fromName, meId }: { target: Target; scope: SearchScope; fromPersonId: string | null; fromName: string | null; meId: string | undefined }) {
  const t = useT();
  const tk = useTokens();
  const contacts = useSocialContacts();
  const [open, setOpen] = useState(false);
  const [members, setMembers] = useState<SocialPerson[] | null>(null);
  const targetKey = `${target.conversationId ?? ""}|${target.communityId ?? ""}`;
  useEffect(() => {
    setMembers(null);
  }, [targetKey]);
  useEffect(() => {
    if (!open || members || scope === "everywhere") return;
    let live = true;
    void socialCall("social.members", { ...target, limit: SOCIAL_LIMITS.membersPageMax })
      .then((r) => live && setMembers(r.members))
      .catch(() => live && setMembers([]));
    return () => {
      live = false;
    };
  }, [open, members, scope, targetKey]);
  const people = useMemo(() => {
    const list = scope === "everywhere" ? (contacts?.friends ?? []) : (members ?? []);
    return list.filter((p) => p.id !== meId).sort((a, b) => a.name.localeCompare(b.name));
  }, [contacts, members, meId, scope]);
  const chosen = fromPersonId === null ? null : fromPersonId === meId ? { id: meId, name: t("messages.list.you") } : { id: fromPersonId, name: fromName ?? "" };
  const label = chosen ? t("messages.search.fromPerson", { name: chosen.name }) : t("messages.search.fromAnyone");
  return (
    <DropdownMenu
      id="messages-search-from"
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="start"
      minW={220}
      maxH={320}
      trigger={(trigger) => (
        <row id={trigger.id} role="button" label={label} expanded={trigger.open} focusable h={26} pl={9} pr={7} gap={5} align="center" radius={radius.full} fill={chosen ? cardFill(tk) : undefined} border={tk.c.borderWeak} hover={cardFill(tk)} onPress={trigger.toggle}>
          <text {...FILTER} color={chosen ? tk.c.textStrong : tk.c.textWeak} nowrap maxW={200} truncate>
            {label}
          </text>
          <Icon icon={Icons.stella.ChevronDown} size={12} color={tk.c.textWeak} />
        </row>
      )}
    >
      <MenuRadioItem id="messages-search-from-anyone" checked={fromPersonId === null} onSelect={() => messagesPanel.setFrom(null)}>
        {t("messages.search.fromAnyoneItem")}
      </MenuRadioItem>
      {meId ? (
        <MenuRadioItem id="messages-search-from-me" checked={fromPersonId === meId} onSelect={() => messagesPanel.setFrom({ id: meId, name: "" })}>
          {t("messages.list.you")}
        </MenuRadioItem>
      ) : null}
      {people.length > 0 ? <MenuSeparator /> : null}
      {scope !== "everywhere" && members === null ? (
        <row h={32} px={12} align="center">
          <WorkingDots />
        </row>
      ) : null}
      {people.map((p) => (
        <MenuRadioItem key={p.id} id={`messages-search-from-${p.handle}`} checked={fromPersonId === p.id} onSelect={() => messagesPanel.setFrom({ id: p.id, name: p.name })}>
          <row gap={8} align="center">
            <PersonAvatar id={p.id} name={p.name} src={p.avatarUrl} size={18} />
            <text {...FILTER} size={fontSize.base} color={tk.c.textStrong} nowrap>
              {p.name}
            </text>
            {handleBesideName(p) ? (
              <text {...FILTER} color={tk.c.textWeak} nowrap>
                {handleBesideName(p)}
              </text>
            ) : null}
          </row>
        </MenuRadioItem>
      ))}
    </DropdownMenu>
  );
}

const withoutTeam = (place: ConversationPlace | undefined) => (place ? { ...place, teamName: null } : place);

const cardFill = (tk: ReturnType<typeof useTokens>) => (tk.dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)");

/** Search in this conversation, its team or everywhere, with each hit opening the conversation at that message. */
export function SearchPanel({ conversation }: { conversation: SocialConversation | null }) {
  const t = useT();
  const tk = useTokens();
  const f = fieldLook(tk);
  const panel = useMessagesPanel();
  const inbox = useSocialInbox();
  const meId = inbox?.me?.id;
  const places = useMemo(() => placesOf(inbox), [inbox]);
  const { scope, target } = useSearchTarget(conversation, panel.scope);
  const team = conversation?.communityId ? inbox?.communities.find((c) => c.id === conversation.communityId) : undefined;
  const query = panel.query;
  const trimmed = query.trim();
  const key = `${scope}|${target.conversationId ?? ""}|${target.communityId ?? ""}|${panel.fromPersonId ?? ""}|${trimmed}`;
  const [results, setResultsState] = useState<Results | null>(() => (lastResults?.key === key ? lastResults : null));
  const setResults = useCallback((next: Results | null | ((prev: Results | null) => Results | null)) => {
    setResultsState((prev) => {
      const value = typeof next === "function" ? next(prev) : next;
      lastResults = value;
      return value;
    });
  }, []);
  const [focused, setFocused] = useState(false);
  const [active, setActiveState] = useState<{ key: string; index: number }>(() => lastActive);
  const setActive = (next: { key: string; index: number }) => {
    lastActive = next;
    setActiveState(next);
  };
  const [retry, setRetry] = useState(0);
  const latest = useRef(key);
  latest.current = key;

  const run = useCallback(
    async (forKey: string, beforeAt?: number) => {
      try {
        const r = await socialCall("social.search", { query: trimmed, ...target, ...(panel.fromPersonId ? { fromPersonId: panel.fromPersonId } : {}), ...(beforeAt ? { beforeAt } : {}), limit: PAGE });
        if (latest.current !== forKey) return;
        setResults((prev) =>
          beforeAt && prev?.key === forKey
            ? { key: forKey, status: "done", hits: [...prev.hits, ...r.hits.filter((h) => !prev.hits.some((p) => p.conversationId === h.conversationId && p.message.seq === h.message.seq))], people: { ...prev.people, ...r.people }, next: r.nextBeforeAt, loadingMore: false }
            : { key: forKey, status: "done", hits: r.hits, people: r.people, next: r.nextBeforeAt, loadingMore: false },
        );
      } catch {
        if (latest.current !== forKey) return;
        setResults((prev) => (beforeAt && prev?.key === forKey ? { ...prev, loadingMore: false, next: null } : { key: forKey, status: "error", hits: [], people: {}, next: null, loadingMore: false }));
      }
    },
    [trimmed, target.conversationId, target.communityId, panel.fromPersonId],
  );

  useEffect(() => {
    if (trimmed.length < 2) {
      setResults(null);
      return;
    }
    if (retry === 0 && lastResults?.key === key && lastResults.status === "done") return;
    setResults((prev) => (prev ? { ...prev, status: "loading" } : { key, status: "loading", hits: [], people: {}, next: null, loadingMore: false }));
    const timer = setTimeout(() => void run(key), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [key, run, setResults, trimmed.length, retry]);

  useEffect(() => {
    if (panel.focusNonce > 0) void rune().focus(FIELD_ID);
  }, [panel.focusNonce]);

  const current = results && results.key === key ? results : null;
  const hits = current?.hits ?? results?.hits ?? [];
  const stale = !current || current.status === "loading";
  const activeIndex = active.key === key ? Math.min(active.index, hits.length - 1) : -1;
  const terms = useMemo(() => searchTerms(trimmed), [trimmed]);

  const loadMore = useCallback(() => {
    if (!current || current.status !== "done" || current.loadingMore || current.next === null) return;
    setResults({ ...current, loadingMore: true });
    void run(current.key, current.next);
  }, [current, run, setResults]);

  const move = (delta: number) => {
    if (hits.length === 0) return;
    const next = activeIndex < 0 ? (delta > 0 ? 0 : hits.length - 1) : (activeIndex + delta + hits.length) % hits.length;
    setActive({ key, index: next });
    void rune().scroll.intoView(hitId(hits[next]!)).catch(() => {});
  };

  const onKey = (e: InputKeyEvent) => {
    if (e.key === "ArrowDown") move(1);
    else if (e.key === "ArrowUp") move(-1);
    else if (e.key === "Enter") {
      const hit = hits[activeIndex < 0 ? 0 : activeIndex];
      if (hit) {
        setActive({ key, index: activeIndex < 0 ? 0 : activeIndex });
        jumpToMessage(hit.conversationId, hit.message.seq);
      }
    } else if (e.key === "Escape") {
      if (query) messagesPanel.setQuery("");
      else messagesPanel.close();
    }
  };

  const scopeItems: SegmentedItem<SearchScope>[] = [
    { value: "conversation", label: t("messages.search.scope.here"), title: conversation ? t("messages.search.scope.hereTitle", { name: conversation.kind === "channel" ? `#${conversation.title}` : conversation.title }) : undefined },
    ...(team ? [{ value: "team" as const, label: t("messages.search.scope.team"), title: t("messages.search.scope.teamTitle", { team: team.name }) }] : []),
    { value: "everywhere", label: t("messages.search.scope.everywhere"), title: t("messages.search.scope.everywhereTitle") },
  ];
  const placeName = scope === "team" && team ? team.name : scope === "conversation" && conversation ? (conversation.kind === "channel" ? `#${conversation.title}` : conversation.title) : null;
  const placeholder = placeName ? t("messages.search.placeholderIn", { place: placeName }) : t("messages.search.placeholderEverywhere");
  const edge = fieldEdge(tk, { focused });

  let body: React.ReactNode;
  if (trimmed.length < 2) {
    body = (
      <col w="full" grow={1} center pb={40}>
        <EmptyState id="messages-search-idle" motif="search" size="compact" title={placeName ? t("messages.search.idleTitleIn", { place: placeName }) : t("messages.search.idleTitleEverywhere")} body={t("messages.search.idleBody")} />
      </col>
    );
  } else if (current?.status === "error") {
    body = (
      <col w="full" grow={1} center gap={12} pb={40} px={24}>
        <text {...NOTE} color={tk.c.textWeak} textAlign="center">
          {t("messages.search.failed")}
        </text>
        <Button id="messages-search-retry" variant="secondary" size="sm" onPress={() => setRetry((n) => n + 1)}>
          {t("messages.search.retry")}
        </Button>
      </col>
    );
  } else if (current?.status === "done" && hits.length === 0) {
    body = (
      <col w="full" grow={1} center pb={40}>
        <EmptyState id="messages-search-none" motif="search" size="compact" title={t("messages.search.noneTitle")} body={placeName ? t("messages.search.noneBodyIn", { query: trimmed, place: placeName }) : t("messages.search.noneBodyEverywhere", { query: trimmed })} />
      </col>
    );
  } else if (hits.length === 0) {
    body = (
      <row w="full" h={60} center>
        <WorkingDots />
      </row>
    );
  } else {
    body = (
      <col id={RESULTS_ID} w="full" grow={1} minH={0} scrollY px={8} pb={12} opacity={stale ? 0.55 : 1} motion={{ dur: 0.15 }} onScrollEdge={(p) => p.nearBottom && loadMore()}>
        {hits.map((hit, index) => (
          <MessageCard
            key={`${hit.conversationId}:${hit.message.seq}`}
            id={hitId(hit)}
            message={hit.message}
            author={hit.message.authorId ? (current?.people[hit.message.authorId] ?? results?.people[hit.message.authorId]) : undefined}
            terms={terms}
            where={scope === "conversation" ? undefined : { place: scope === "team" ? withoutTeam(places.get(hit.conversationId)) : places.get(hit.conversationId), fallbackTitle: hit.conversationTitle }}
            active={index === activeIndex}
            meId={meId}
            onPress={() => {
              setActive({ key, index });
              jumpToMessage(hit.conversationId, hit.message.seq);
            }}
          />
        ))}
        {current?.loadingMore ? (
          <row w="full" h={44} center>
            <WorkingDots />
          </row>
        ) : current?.status === "done" && current.next === null && hits.length >= PAGE ? (
          <text {...NOTE} size={fontSize.xs} color={tk.c.textWeaker} textAlign="center" py={14}>
            {t("messages.search.end")}
          </text>
        ) : null}
      </col>
    );
  }

  return (
    <col w="full" h="full" minH={0}>
      <col w="full" px={14} gap={10} pb={10} shrink={false}>
        <row
          id={`${FIELD_ID}-wrapper`}
          w="full"
          h={FIELD_H + 4}
          pl={10}
          pr={4}
          gap={8}
          align="center"
          radius={FIELD_RADIUS}
          fill={f.fill}
          border={edge.border}
          hoverBorder={edge.hoverBorder}
          shadows={edge.shadows}
          motion={{ dur: 0.12 }}
        >
          <Icon icon={Icons.stella.Search} size={15} color={tk.c.textMuted} />
          <input
            id={FIELD_ID}
            value={query}
            placeholder={placeholder}
            placeholderColor={tk.c.textWeaker}
            label={placeholder}
            autoFocus
            {...FIELD_TEXT}
            color={tk.c.textStrong}
            grow={1}
            shrink
            minW={0}
            keys={FIELD_KEYS}
            onKey={onKey}
            onFocus={setFocused}
            onInput={(v: string) => messagesPanel.setQuery(v.slice(0, 200))}
          />
          {query ? <IconButton id="messages-search-clear" icon={Icons.stella.X} label={t("messages.search.clear")} size="sm" onPress={() => { messagesPanel.setQuery(""); void rune().focus(FIELD_ID); }} /> : null}
        </row>
        {conversation ? <Segmented id="messages-search-scope" size="sm" w="full" value={scope} items={scopeItems} label={t("messages.search.scope.label")} onValueChange={(v) => messagesPanel.setScope(v)} /> : null}
        <row w="full" align="center" gap={8}>
          <FromFilter target={target} scope={scope} fromPersonId={panel.fromPersonId} fromName={panel.fromName} meId={meId} />
        </row>
      </col>
      {body}
    </col>
  );
}