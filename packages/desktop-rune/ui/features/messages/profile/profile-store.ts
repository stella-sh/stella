import { useSyncExternalStore } from "react";
import type { SocialPerson } from "@stella/contracts/backend/social";
import { onMessagesAccountChange } from "../outbox";

export type PersonCardSide = "top" | "bottom" | "left" | "right";

export type ProfileOverlays = {
  card: { person: SocialPerson; anchorId: string | null; side: PersonCardSide; opened: number } | null;
  myProfile: boolean;
  invite: { code: string; opened: number } | null;
};

let state: ProfileOverlays = { card: null, myProfile: false, invite: null };
const listeners = new Set<() => void>();

const set = (patch: Partial<ProfileOverlays>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

onMessagesAccountChange(() => set({ card: null, myProfile: false, invite: null }));

export const useProfileOverlays = (): ProfileOverlays => useSyncExternalStore(subscribe, () => state);

/** Shows a person's card: hung from `anchorId` (an element id) when given, else centred. */
export function openPersonCard({ person, anchorId, side = "right" }: { person: SocialPerson; anchorId?: string | null; side?: PersonCardSide }) {
  set({ card: { person, anchorId: anchorId ?? null, side, opened: Date.now() } });
}

export function closePersonCard() {
  set({ card: null });
}

/** Your own profile and privacy settings. */
export function openMyProfile() {
  set({ card: null, myProfile: true });
}

export function closeMyProfile() {
  set({ myProfile: false });
}

/** An invite link or bare code someone gave you; shows who or which team it is before joining. */
export function openInvite(codeOrUrl: string) {
  const code = inviteCodeOf(codeOrUrl);
  if (!code) return;
  set({ card: null, invite: { code, opened: Date.now() } });
}

export function closeInvite() {
  set({ invite: null });
}

/** The code out of `https://stella.sh/i/<code>`, `stella.sh/i/<code>` or a bare code. */
export function inviteCodeOf(value: string): string | null {
  const trimmed = value.trim().replace(/[?#].*$/u, "").replace(/\/+$/u, "");
  const last = trimmed.split("/").at(-1) ?? "";
  return /^[A-Za-z0-9_-]{4,64}$/u.test(last) ? last : null;
}