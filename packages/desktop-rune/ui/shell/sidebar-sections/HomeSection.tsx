import { memo, useCallback } from "react";
import { EmptyState } from "../../kit";
import { NOTHING_IN_PROGRESS, WorkspaceSections } from "../workspace/WorkspaceSections";

function EmptyActivityOverview({ label = "No active tasks" }: { label?: string }) {
  return <EmptyState id="activity-empty-working" motif="working" size="compact" title={label} />;
}

/**
 * desktop-ui's `ActivityOverview`: `.sidebar-search` holding the overview variant of the workspace sections.
 * Each level shrinks to what holds it (Rune columns keep their content's height unless told to), so a
 * long list stops at the popover's height and scrolls inside `#workspace-sections` instead of being cut off.
 */
export const ActivityOverview = memo(function ActivityOverview({ onNavigate, focus }: { onNavigate?: () => void; focus?: "progress" } = {}) {
  const renderEmpty = useCallback(() => <EmptyActivityOverview label={focus === "progress" ? NOTHING_IN_PROGRESS : undefined} />, [focus]);
  return (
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
  );
});
