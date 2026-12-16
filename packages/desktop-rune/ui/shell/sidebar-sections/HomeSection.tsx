import type { BoxProps } from "../../../host/rune-jsx/props";
import { memo, useCallback, useContext } from "react";
import { useChatComposer } from "@/context/use-chat-runtime";
import { isMobileRuneHost, isWebsiteHost } from "@/platform/capabilities";
import { useT } from "@/shared/i18n";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { ActivityRowMotion } from "../workspace/activity-rows";
import { ActivityTraceLive } from "../workspace/TaskInk";
import { EmptyState } from "../../kit";
import { WorkspaceSections } from "../workspace/WorkspaceSections";

// The modal otherwise restores focus to the task button. Leave touch keyboards alone.
export function useActivityDismiss(close: () => void) {
  const { requestFocus } = useChatComposer();
  return useCallback<NonNullable<BoxProps["onDismiss"]>>((outsidePress) => {
    close();
    if (isMobileRuneHost() || (isWebsiteHost() && window.matchMedia("(pointer: coarse)").matches)) return;
    // Otherwise mousedown blurs the composer again after the pointerdown handler.
    if (isWebsiteHost()) outsidePress?.preventDefault();
    requestFocus?.();
  }, [close, requestFocus]);
}

function EmptyActivityOverview({ progress }: { progress: boolean }) {
  const t = useT();
  const moving = useContext(ActivityRowMotion);
  return <EmptyState live={moving} id="activity-empty-working" motif="working" size="compact" title={t(progress ? "shell.workspace.nothingInProgress" : "shell.home.noActiveTasks")} />;
}

export const ActivityOverview = memo(function ActivityOverview({ onNavigate, focus }: { onNavigate?: () => void; focus?: "progress" } = {}) {
  // Rows spin and shimmer, and working tasks' traces flow, for as long as the panel is open in a shown window;
  // a hidden window rests them.
  const moving = useDocumentVisible();
  const renderEmpty = useCallback(() => <EmptyActivityOverview progress={focus === "progress"} />, [focus]);
  return (
    <ActivityRowMotion.Provider value={moving}>
      <ActivityTraceLive.Provider value={moving}>
      <col id="sidebar-search" grow={1} shrink minH={0}>
        <col id="sidebar-search-body" shrink minH={0} px={8} pb={10}>
          <WorkspaceSections
            variant="overview"
            searchMode="quick"
            onNavigate={onNavigate}
            focus={focus}
            renderEmpty={renderEmpty}
          />
        </col>
      </col>
      </ActivityTraceLive.Provider>
    </ActivityRowMotion.Provider>
  );
});
