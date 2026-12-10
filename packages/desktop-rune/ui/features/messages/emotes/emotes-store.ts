import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { SocialEmote, SocialEmoteCalls } from "@stella/contracts/backend/social-emotes";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { uiState } from "@/platform/ui-state";
import { socialCall, useSocialInbox } from "../social-source";
import { onMessagesAccountChange } from "../outbox";

type TeamEmotes = SocialEmoteCalls["social.teamEmotes"]["result"];

/** The viewer's own emotes (`social.emotes`, live on every device). */
export function useMyEmotes(): SocialEmote[] {
  return useBackendView("social.emotes", {}).value?.emotes ?? EMPTY;
}
const EMPTY: SocialEmote[] = [];

const teams = new Map<string, { at: number; value: TeamEmotes }>();
const teamLoads = new Map<string, Promise<void>>();
const teamListeners = new Set<() => void>();
let teamRevision = 0;
const TEAM_FRESH_MS = 15_000;

const bumpTeams = () => {
  teamRevision += 1;
  for (const listener of teamListeners) listener();
};

onMessagesAccountChange(() => {
  teams.clear();
  teamLoads.clear();
  bumpTeams();
});

/** Fetches a Team's emotes again (after a change here, or when the picker opens and they are a minute old). */
export function refreshTeamEmotes(communityId: string, force = false): Promise<void> {
  const held = teams.get(communityId);
  if (!force && held && Date.now() - held.at < TEAM_FRESH_MS) return Promise.resolve();
  const inflight = teamLoads.get(communityId);
  if (inflight && !force) return inflight;
  const load = socialCall("social.teamEmotes", { communityId })
    .then((value) => {
      teams.set(communityId, { at: Date.now(), value });
      bumpTeams();
    })
    .catch(() => undefined)
    .finally(() => teamLoads.delete(communityId));
  teamLoads.set(communityId, load);
  return load;
}

const subscribeTeams = (listener: () => void) => {
  teamListeners.add(listener);
  return () => teamListeners.delete(listener);
};

/** A Team's emotes and the pictures its admins removed; null outside a Team. */
export function useTeamEmotes(communityId: string | null | undefined): TeamEmotes | null {
  useSyncExternalStore(subscribeTeams, () => teamRevision);
  useEffect(() => {
    if (communityId) void refreshTeamEmotes(communityId);
  }, [communityId]);
  return communityId ? (teams.get(communityId)?.value ?? null) : null;
}

/** What `:name:` would draw as when sent from here: the viewer's own, then this Team's (the order the server resolves in). */
export function useSendableEmotes(communityId: string | null | undefined): Array<{ name: string; url: string; team: boolean }> {
  const mine = useMyEmotes();
  const team = useTeamEmotes(communityId);
  return useMemo(() => {
    const out = mine.map((e) => ({ name: e.name, url: e.url, team: false }));
    const taken = new Set(out.map((e) => e.name));
    for (const e of team?.emotes ?? []) if (!taken.has(e.name)) out.push({ name: e.name, url: e.url, team: true });
    return out;
  }, [mine, team]);
}

type Disk = { root: string; key: (url: string) => string; has: (path: string) => Promise<boolean>; write: (path: string, bytes: Uint8Array) => Promise<void> };
let disk: Promise<Disk | null> | null = null;

/** The computer's disk, where there is one (Node's modules load lazily so a host without them, like the phone, just skips the cache). */
const openDisk = (): Promise<Disk | null> =>
  (disk ??= (async () => {
    try {
      const [{ createHash }, fsp, { homedir }, { join }] = await Promise.all([import("node:crypto"), import("node:fs/promises"), import("node:os"), import("node:path")]);
      const root = join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "cache", "messages-emotes");
      return {
        root,
        key: (url: string) => join(root, `${createHash("sha256").update(url).digest("hex").slice(0, 32)}.img`),
        has: (path: string) => fsp.stat(path).then(() => true, () => false),
        write: async (path: string, bytes: Uint8Array) => {
          await fsp.mkdir(root, { recursive: true });
          const part = `${path}.${process.pid}.part`;
          await fsp.writeFile(part, bytes);
          await fsp.rename(part, path);
        },
      };
    } catch {
      return null;
    }
  })());
const files = new Map<string, string | null>();
const fileLoads = new Map<string, Promise<void>>();
const fileListeners = new Set<() => void>();
let fileRevision = 0;


/**
 * Emote pictures as files on this computer, which the engine draws inside text (one line tall) without asking the network
 * again. A picture is fetched once and kept; its URL never changes what it shows.
 */
function loadFile(url: string): Promise<void> {
  const inflight = fileLoads.get(url);
  if (inflight) return inflight;
  const load = (async () => {
    const here = await openDisk();
    if (!here) {
      files.set(url, url);
      return;
    }
    const path = here.key(url);
    if (!(await here.has(path))) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(String(response.status));
      await here.write(path, new Uint8Array(await response.arrayBuffer()));
    }
    files.set(url, path);
  })()
    .catch(() => {
      files.set(url, null);
    })
    .finally(() => {
      fileLoads.delete(url);
      fileRevision += 1;
      for (const listener of fileListeners) listener();
    });
  fileLoads.set(url, load);
  return load;
}

const subscribeFiles = (listener: () => void) => {
  fileListeners.add(listener);
  return () => fileListeners.delete(listener);
};

/** name → local picture file for each emote whose picture is here; null until all of them are (so a line never jumps twice). */
export function useEmoteFiles(emotes: Record<string, string> | null): Record<string, string> | null {
  const revision = useSyncExternalStore(subscribeFiles, () => fileRevision);
  const urls = useMemo(() => (emotes ? Object.values(emotes) : []), [emotes]);
  useEffect(() => {
    for (const url of urls) if (!files.has(url)) void loadFile(url);
  }, [urls]);
  return useMemo(() => {
    if (!emotes) return null;
    const out: Record<string, string> = {};
    for (const [name, url] of Object.entries(emotes)) {
      if (!files.has(url)) return null;
      const path = files.get(url);
      if (path) out[name] = path;
    }
    return out;
  }, [emotes, revision]);
}

type MakerRequest = { prompt: string; nonce: number } | null;
let makerRequest: MakerRequest = null;
const makerListeners = new Set<() => void>();

/** Asks the open conversation's emoji picker to open on "Make an emote" with this description (the composer's `:` menu). */
export function requestEmoteMaker(prompt: string) {
  makerRequest = { prompt, nonce: (makerRequest?.nonce ?? 0) + 1 };
  for (const listener of makerListeners) listener();
}

export function useEmoteMakerRequest(): MakerRequest {
  return useSyncExternalStore(
    (listener) => {
      makerListeners.add(listener);
      return () => makerListeners.delete(listener);
    },
    () => makerRequest,
  );
}

export function takeEmoteMakerPrompt(): string {
  const prompt = makerRequest?.prompt ?? "";
  makerRequest = null;
  return prompt;
}

/** The emotes a message draws: its own map minus pictures this Team's admins removed. */
export function useMessageEmotes(emotes: Record<string, string> | undefined, communityId: string | null | undefined): Record<string, string> | null {
  const team = useTeamEmotes(communityId);
  return useMemo(() => {
    if (!emotes) return null;
    const removed = new Set(team?.removed ?? []);
    const shown = Object.entries(emotes).filter(([, url]) => !removed.has(url));
    return shown.length ? Object.fromEntries(shown) : null;
  }, [emotes, team]);
}


/** The Team a conversation belongs to (a channel's), or null. */
export function useCommunityOf(conversationId: string | null | undefined): string | null {
  const inbox = useSocialInbox();
  return useMemo(() => {
    if (!conversationId || !inbox) return null;
    const direct = inbox.conversations.find((c) => c.id === conversationId);
    if (direct) return direct.communityId;
    for (const team of inbox.communities) if (team.channels.some((c) => c.id === conversationId)) return team.id;
    return null;
  }, [conversationId, inbox]);
}

const RECENT_EMOTES_KEY = "stella.messages.emoteRecent";
const RECENT_EMOTES_MAX = 12;
const recentListeners = new Set<() => void>();
let recentEmotes: { raw: string | null; list: readonly string[] } = { raw: null, list: [] };

const readRecentEmotes = (): readonly string[] => {
  const raw = uiState.getItem(RECENT_EMOTES_KEY);
  if (raw === recentEmotes.raw) return recentEmotes.list;
  let list: string[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter((v): v is string => typeof v === "string" && /^:[a-z0-9_]{2,32}:$/u.test(v)).slice(0, RECENT_EMOTES_MAX);
  } catch {}
  recentEmotes = { raw, list };
  return list;
};

/** Notes an emote this person just used (`:name:`), newest first, for quick reactions. Anything else is ignored. */
export function rememberEmote(value: string): void {
  if (!/^:[a-z0-9_]{2,32}:$/u.test(value)) return;
  uiState.setItem(RECENT_EMOTES_KEY, JSON.stringify([value, ...readRecentEmotes().filter((v) => v !== value)].slice(0, RECENT_EMOTES_MAX)));
  for (const listener of recentListeners) listener();
}

const subscribeRecentEmotes = (listener: () => void) => {
  recentListeners.add(listener);
  return () => recentListeners.delete(listener);
};

/**
 * Emotes to offer as one-tap reactions here: the ones this person used lately that still send from this conversation,
 * then their own and the Team's, up to `max`.
 */
export function useQuickReactionEmotes(communityId: string | null | undefined, max = 3): Array<{ emoji: string; url: string }> {
  const recent = useSyncExternalStore(subscribeRecentEmotes, readRecentEmotes);
  const sendable = useSendableEmotes(communityId);
  return useMemo(() => {
    const byName = new Map(sendable.map((e) => [`:${e.name}:`, e.url]));
    const out: Array<{ emoji: string; url: string }> = [];
    for (const emoji of [...recent, ...byName.keys()]) {
      const url = byName.get(emoji);
      if (url && !out.some((e) => e.emoji === emoji)) out.push({ emoji, url });
      if (out.length >= max) break;
    }
    return out;
  }, [recent, sendable, max]);
}
