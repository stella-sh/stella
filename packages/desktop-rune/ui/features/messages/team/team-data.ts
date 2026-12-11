import { useCallback, useEffect, useRef, useState } from "react";
import type { SocialConversation, SocialInvite, SocialMember, SocialPerson } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { socialCall } from "../social-source";
import { errorText } from "./team-admin";

export type Loaded<T> = { data: T | undefined; error: string | null; loading: boolean; reload: () => void };

function useLoad<T>(key: string | null, load: () => Promise<T>): Loaded<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (key === null) return;
    if (lastKey.current !== key) {
      lastKey.current = key;
      setData(undefined);
    }
    let live = true;
    setLoading(true);
    setError(null);
    loadRef
      .current()
      .then((value) => {
        if (live) setData(value);
      })
      .catch((cause: unknown) => {
        if (live) setError(errorText(cause));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [key, tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data, error, loading, reload };
}

const MEMBER_PAGES_MAX = Math.ceil(SOCIAL_LIMITS.communityMaxMembers / SOCIAL_LIMITS.membersPageMax);

async function allMembers(args: { conversationId?: string; communityId?: string }): Promise<SocialMember[]> {
  const out: SocialMember[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MEMBER_PAGES_MAX; page += 1) {
    const result: { members: SocialMember[]; cursor: string | null } = await socialCall("social.members", { ...args, limit: SOCIAL_LIMITS.membersPageMax, ...(cursor ? { cursor } : {}) });
    out.push(...result.members);
    cursor = result.cursor;
    if (!cursor) break;
  }
  return out;
}

/** Everyone in a team, or in one channel or group when given a conversation. */
export function useMembers(target: { communityId: string } | { conversationId: string } | null, revision = 0): Loaded<SocialMember[]> {
  const key = target ? `${"communityId" in target ? `t:${target.communityId}` : `c:${target.conversationId}`}:${revision}` : null;
  return useLoad(key, () => allMembers(target!));
}

export function useBrowseChannels(communityId: string | null, revision = 0): Loaded<SocialConversation[]> {
  return useLoad(communityId ? `${communityId}:${revision}` : null, async () => (await socialCall("social.browseChannels", { communityId: communityId! })).channels);
}

export function useInvites(communityId: string | null, enabled: boolean): Loaded<SocialInvite[]> {
  return useLoad(communityId && enabled ? communityId : null, async () => (await socialCall("social.invites", { communityId: communityId! })).invites);
}

export type BannedPerson = SocialPerson & { bannedAt: number };

export function useBans(communityId: string | null, enabled: boolean, revision = 0): Loaded<BannedPerson[]> {
  return useLoad(communityId && enabled ? `${communityId}:${revision}` : null, async () => (await socialCall("social.bans", { communityId: communityId! })).people);
}

/** Everyone the viewer may put in a group: friends, then teammates from every team they're on. */
export async function loadTeammates(communityIds: string[]): Promise<SocialMember[]> {
  const lists = await Promise.all(communityIds.map((communityId) => allMembers({ communityId }).catch(() => [] as SocialMember[])));
  const seen = new Set<string>();
  const out: SocialMember[] = [];
  for (const list of lists) {
    for (const member of list) {
      if (seen.has(member.id) || member.relation === "self" || member.relation === "blocked") continue;
      seen.add(member.id);
      out.push(member);
    }
  }
  return out;
}