import { useSyncExternalStore } from "react";
import type { SocialCommunity, SocialConversation, SocialInbox } from "@stella/contracts/backend/social";
import { messagesNav } from "../messages-nav";

export type TeamSettingsTab = "general" | "channels" | "members" | "invites";

/** Which team or group dialog is open. One at a time; opening another replaces it. */
export type TeamAdminTarget =
  | { kind: "create" }
  | { kind: "join"; code?: string }
  | { kind: "settings"; communityId: string; tab?: TeamSettingsTab }
  | { kind: "browse"; communityId: string }
  | { kind: "channel"; communityId: string; conversationId?: string; back?: TeamAdminTarget }
  | { kind: "invite"; communityId: string; back?: TeamAdminTarget }
  | { kind: "addPeople"; communityId: string; back?: TeamAdminTarget }
  | { kind: "members"; conversationId: string }
  | { kind: "newGroup" };

/** A question asked on top of whatever dialog is open (leave, delete, remove, ban…). */
export type TeamConfirm = {
  id: string;
  title: string;
  body?: string;
  confirmLabel: string;
  run: () => Promise<unknown>;
};

type State = { target: TeamAdminTarget | null; confirm: TeamConfirm | null };

let state: State = { target: null, confirm: null };
const listeners = new Set<() => void>();

const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const teamAdmin = {
  get: () => state,
  open(target: TeamAdminTarget) {
    set({ target });
  },
  close() {
    set({ target: null });
  },
  /** Closes the open dialog, returning to the one it was opened from. */
  finish() {
    const back = state.target && "back" in state.target ? state.target.back : undefined;
    set({ target: back ?? null });
  },
  confirm(confirm: TeamConfirm) {
    set({ confirm });
  },
  closeConfirm() {
    set({ confirm: null });
  },
};

export const useTeamAdmin = (): State => useSyncExternalStore(subscribe, teamAdmin.get);

export const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
/** A conversation the inbox knows, with its team when it is a channel. */
export const findInInbox = (inbox: SocialInbox | undefined, conversationId: string): { conversation: SocialConversation; team: SocialCommunity | null } | null => {
  if (!inbox) return null;
  const direct = inbox.conversations.find((c) => c.id === conversationId);
  if (direct) return { conversation: direct, team: direct.communityId ? (inbox.communities.find((t) => t.id === direct.communityId) ?? null) : null };
  for (const team of inbox.communities) {
    const channel = team.channels.find((c) => c.id === conversationId);
    if (channel) return { conversation: channel, team };
  }
  return null;
};

export const isTeamAdmin = (team: Pick<SocialCommunity, "role"> | null | undefined): boolean => team?.role === "owner" || team?.role === "admin";

/** After leaving or deleting a team, stop showing one of its channels. */
export const stepOutOfTeam = (team: Pick<SocialCommunity, "channels">) => {
  const open = messagesNav.get().conversationId;
  if (open && team.channels.some((c) => c.id === open)) messagesNav.select(null);
};
