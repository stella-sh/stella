import { memo, useCallback } from "react";
import { useT } from "@/shared/i18n";
import { EmptyState } from "../../kit";
import { fontSize, look, useTokens } from "../../theme";
import { onPhone } from "../phone";
import { WorkspaceSections, type FirstFill } from "../workspace/WorkspaceSections";
import { ActivityTraceLive } from "../workspace/TaskInk";

const PHONE_EMPTY_TEXT = look(fontSize.sm, 400, { lh: 1.4 });

/** The phone's sheet says it in a line of text at its rows' inset, as the React Native sheet did. */
function PhoneEmptyActivityOverview({ label }: { label: string }) {
  const tk = useTokens();
  return (
    <row w="full" px={16} pt={14} pb={16} align="center">
      <text {...PHONE_EMPTY_TEXT} color={tk.c.textWeak}>
        {label}
      </text>
    </row>
  );
}

function EmptyActivityOverview({ progress }: { progress: boolean }) {
  const t = useT();
  const label = t(progress ? "shell.workspace.nothingInProgress" : "shell.home.noActiveTasks");
  if (onPhone()) return <PhoneEmptyActivityOverview label={label} />;
  return (
  <col w="full" px={8} pb={10}>
    <EmptyState id="activity-empty-working" motif="working" size="compact" title={t(progress ? "shell.workspace.nothingInProgress" : "shell.home.noActiveTasks")} />
  </col>
);
}

/**
 * desktop-ui's `ActivityOverview`: `.sidebar-search` holding the overview variant of the workspace sections.
 * Each level shrinks to what holds it (Rune columns keep their content's height unless told to), so a
 * long list stops at the popover's height and scrolls inside `#workspace-sections` instead of being cut off.
 * `firstFill` (the phone's status pill) draws only the rows its first screen shows, the rest once it rests.
 */
export const ActivityOverview = memo(function ActivityOverview({
  onNavigate,
  firstFill,
  focus,
}: { onNavigate?: () => void; firstFill?: FirstFill; focus?: "progress" } = {}) {
  const renderEmpty = useCallback(() => <EmptyActivityOverview progress={focus === "progress"} />, [focus]);
  // Working tasks' traces flow for as long as the list is open (each trace still rests when its surface is hidden).
  return (
    <ActivityTraceLive.Provider value>
    <col id="sidebar-search" grow={1} shrink minH={0}>
      {/* The overview's inset is inside its scroller (WorkspaceSections), so rows scroll under the panel's edge fades. */}
      <col id="sidebar-search-body" shrink minH={0}>
        <WorkspaceSections
          variant="overview"
          searchMode="quick"
          onNavigate={onNavigate}
          firstFill={firstFill}
          focus={focus}
          renderEmpty={renderEmpty}
        />
      </col>
    </col>
    </ActivityTraceLive.Provider>
  );
});
