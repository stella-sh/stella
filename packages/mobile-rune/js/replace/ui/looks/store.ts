import type { LookDefinition, LookId } from "../../../../../desktop-rune/ui/looks/types";

export const KEPT_NOTICE_MS = 6000;

export type TryOn = { origin: LookId | null };
export type LookState = {
  worn: LookId | null;
  kept: LookId | null;
  tryOn: TryOn | null;
  keptAt: number | null;
  failed: LookId | null;
};

const EMPTY_STATE: LookState = { worn: null, kept: null, tryOn: null, keptAt: null, failed: null };
const noopUnsub = () => {};

/** Phone does not ship desktop Looks; state is always empty and actions are no-ops. */
export const lookState = (): LookState => EMPTY_STATE;
export const useLookState = (): LookState => EMPTY_STATE;
export const subscribeLooks = (_listener: () => void) => noopUnsub;
export const loadLook = (_id: LookId | null): PromiseLike<LookDefinition | null> => Promise.resolve(null);
export const lookDefinition = (_id: LookId | null): LookDefinition | null | undefined => null;
export const tryOnRing = (_origin: LookId | null): (LookId | null)[] => [];
export const preloadFirstLook = () => {};
export const startTryOn = async (_first?: LookId): Promise<void> => {};
export const wearTryOn = async (_id: LookId | null): Promise<void> => {};
export const keepLook = async (): Promise<void> => {};
export const undoTryOn = async (): Promise<void> => {};
export const setKeptLook = async (_id: LookId | null): Promise<void> => {};
export const failLook = (_id: LookId) => {};
export const dismissKeptNotice = () => {};
export const preloadLooks = () => {};
