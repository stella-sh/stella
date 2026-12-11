import { useCallback, useSyncExternalStore } from "react";
import { showToast, type ToastOptions } from "@/kit";
import type { ConnectPlanNoticeState } from "@/features/chat/connect-plan/connect-plan-types";
import type { PersonalSetupEngine } from "@stella/contracts/personal-setup";
import {
  createComposerNoticeStore,
  selectComposerNotice,
  type ComposerNoticeBase,
  type ComposerNoticeInputOf,
} from "@stella/contracts/composer-notice";

export type ComposerNoticeKind = "sign-in" | "upgrade" | "limit" | "provider" | "setup";

export type ComposerNoticeAction = {
  label: string;
  onClick: () => void;
};

export type ComposerNotice = ComposerNoticeBase & {
  kind: ComposerNoticeKind;
  title: string;
  description?: string;
  action?: ComposerNoticeAction;
  secondaryAction?: ComposerNoticeAction;
  claudeSignIn?: { email?: string; place?: "cloud"; continues?: boolean; dismissKey?: string };
  connectPlan?: ConnectPlanNoticeState;
  /** "Have {AI} set up Stella for you", right after that AI was connected. */
  personalSetup?: { engine: PersonalSetupEngine };
  onClose?: () => void;
};

export type ComposerNoticeInput = ComposerNoticeInputOf<ComposerNotice>;

export const VOICE_FAILURE_NOTICE_ID = "voice-session-failure";

const store = createComposerNoticeStore<ComposerNotice>();
let mountedSurfaces = 0;

export const showComposerNotice = store.show;
export const dismissComposerNotice = store.dismiss;
export const clearComposerNotices = store.clear;

export const useComposerNotice = (
  conversationId: string | null | undefined,
): ComposerNotice | null => {
  const getScopedSnapshot = useCallback(
    () => selectComposerNotice(store.snapshot(), conversationId),
    [conversationId],
  );
  return useSyncExternalStore(store.subscribe, getScopedSnapshot, getScopedSnapshot);
};

export const registerComposerNoticeSurface = (): (() => void) => {
  mountedSurfaces += 1;
  return () => {
    mountedSurfaces = Math.max(0, mountedSurfaces - 1);
  };
};

export const hasComposerNoticeSurface = (): boolean => mountedSurfaces > 0;

export const presentComposerNotice = (
  notice: ComposerNoticeInput,
  fallback?: ToastOptions,
): void => {
  if (hasComposerNoticeSurface()) {
    showComposerNotice(notice);
    return;
  }
  showToast(
    fallback ?? {
      title: notice.title,
      description: notice.description,
      variant: "error",
      duration: 8000,
      action: notice.action,
      secondaryAction: notice.secondaryAction,
    },
  );
};
