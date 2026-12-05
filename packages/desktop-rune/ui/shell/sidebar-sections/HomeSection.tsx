import { memo, useCallback } from "react";
import { EmptyState } from "../../kit";
import { NOTHING_IN_PROGRESS, WorkspaceSections } from "../workspace/WorkspaceSections";

function EmptyActivityOverview({ label = "No active tasks" }: { label?: string }) {
  return <EmptyState id="activity-empty-working" motif="working" size="compact" title={label} />;
}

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
