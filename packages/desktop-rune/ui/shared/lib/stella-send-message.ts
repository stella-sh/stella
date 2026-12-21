import { readViewAction, VIEW_SEND_TRIGGER, type ViewAction } from "@stella/contracts/backend/views";
import { isUntitledInlineView } from "@stella/contracts/inline-views";
import type { StarterTap } from "@stella/contracts/telemetry/anonymous-counts";

export const STELLA_SEND_MESSAGE_EVENT = "stella:send-message";

export type StellaSendMessageDetail = {
  text: string;
  uiVisibility?: "visible" | "hidden";
  triggerKind?: string;
  triggerSource?: string;
  targetAgentId?: string;
  viewPath?: string;
  viewLabel?: string;
  starter?: StarterTap;
  nextStep?: boolean;
  onResult?: (accepted: boolean) => void;
};

export function toStellaMessageMetadata(
  detail: StellaSendMessageDetail,
  viewTitle?: string,
): {
  ui?: { visibility?: "visible" | "hidden" };
  context?: { viewAction: ViewAction };
  trigger?: { kind?: string; source?: string };
} | undefined {
  const uiVisibility = detail.uiVisibility;
  const triggerKind = detail.triggerKind?.trim();
  const untitled = detail.viewPath !== undefined && isUntitledInlineView(detail.viewPath);
  const triggerSource = untitled ? "your reply" : detail.triggerSource?.trim();
  const targetAgentId = detail.targetAgentId?.trim();

  if (!uiVisibility && !triggerKind && !triggerSource && !targetAgentId) {
    return undefined;
  }

  const viewAction = triggerKind === VIEW_SEND_TRIGGER
    ? readViewAction({ viewAction: { title: untitled ? detail.viewLabel : viewTitle || triggerSource, label: detail.viewLabel } })
    : undefined;
  return {
    ...(viewAction ? { context: { viewAction } } : {}),
    ...(uiVisibility ? { ui: { visibility: uiVisibility } } : {}),
    ...((triggerKind || triggerSource || targetAgentId)
      ? {
          trigger: {
            ...(triggerKind ? { kind: triggerKind } : {}),
            ...(triggerSource ? { source: triggerSource } : {}),
            ...(targetAgentId ? { targetAgentId } : {}),
          },
        }
      : {}),
  };
}

