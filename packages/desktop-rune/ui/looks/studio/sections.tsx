import { memo, type ReactNode } from "react";
import { getCronTriggerKind, type LocalCronJobRecord } from "@stella/contracts/scheduling";
import { formatNextRun } from "@stella/contracts/schedule-format";
import { isEventIdle } from "@stella/contracts/schedule-triggers";
import { openScheduleFocused } from "@/features/schedule/schedule-focus";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { useT } from "@/shared/i18n";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { EmptyState, Icons, type IconData } from "../../kit";
import { minimizedTray } from "../../shell/dock/minimized-tray-store";
import { ACTIVITY_SCALE, ActivityScaleScope, type ActivityScale } from "../../shell/workspace/activity-rows";
import { WorkspaceSections } from "../../shell/workspace/WorkspaceSections";
import { look, useTokens } from "../../theme";
import { useViewIcon } from "../../views/ViewRenderer";
import { type AppRow, type FileRow, useMinute } from "../live";
import { useLookText } from "../seams";
import { MoreRow, QuietLine, RailRow, studioLook } from "./parts";
import { WORDS } from "./words";

/** Where a section's list is shown: in the rail (a few rows, a quiet line when empty) or in the collapsed rail's popover (more rows, the app's own empty state). */
export type ListPlace = "rail" | "popover";

type ListProps = { place: ListPlace; onNavigate?: () => void };

const LIMIT: Record<ListPlace, number> = { rail: 6, popover: 14 };

const keyOf = (id: string) => id.replace(/[^\w-]/gu, "_").slice(-40);

/** The activity rows at the rail's own density. */
const RAIL_SCALE: ActivityScale = {
  ...ACTIVITY_SCALE.compact,
  title: 13,
  meta: 11.5,
  label: 11.5,
  step: 12,
  icon: 14,
  iconBox: 16,
  rowPy: 5,
  rowPx: 8,
  rowGap: 9,
  radius: 7,
  chevron: 22,
  chevronIcon: 12,
  sectionMt: 8,
  sectionMb: 2,
  pad: { top: 0, x: 8, bottom: 2 },
};

/** The running tasks: Activity's own rows, so a row unfolds its steps and opens its task exactly as Activity does. */
export const TasksList = memo(function TasksList({ any }: { any: boolean }) {
  const words = useLookText(WORDS);
  if (!any) return <QuietLine id="studio-tasks-empty">{words.nothingRunning}</QuietLine>;
  return (
    <col id="studio-tasks" w="full" minW={0}>
      <>
        <ActivityScaleScope scale={RAIL_SCALE}>
          <WorkspaceSections variant="overview" searchMode="quick" focus="progress" />
        </ActivityScaleScope>
      </>
    </col>
  );
});


function AppLine({ row, onNavigate }: { row: AppRow; onNavigate?: () => void }) {
  const icon = useViewIcon(row.icon) ?? Icons.stella.AppWindowMac;
  return (
    <RailRow
      id={`studio-app-${keyOf(row.key)}`}
      icon={icon}
      title={row.title}
      lit={row.lit}
      onPress={() => {
        onNavigate?.();
        row.open();
      }}
    />
  );
}

/** The user's Apps, then their Views, opening as the Apps place opens them. */
export const AppsList = memo(function AppsList({ rows, place, onNavigate }: ListProps & { rows: readonly AppRow[] }) {
  const t = useT();
  if (rows.length === 0) {
    return place === "popover" ? (
      <EmptyState id="studio-apps-empty-art" motif="apps" size="compact" title={t("app.apps.emptyTitle")} />
    ) : (
      <QuietLine id="studio-apps-empty">{t("app.apps.emptyTitle")}</QuietLine>
    );
  }
  const limit = LIMIT[place];
  return (
    <col w="full" gap={1}>
      {rows.slice(0, limit).map((row) => (
        <AppLine key={row.key} row={row} onNavigate={onNavigate} />
      ))}
      {rows.length > limit ? (
        <MoreRow
          id="studio-apps-more"
          label={t("email.card.showAll", { count: rows.length })}
          onPress={() => {
            onNavigate?.();
            minimizedTray.openSection("apps");
          }}
        />
      ) : null}
    </col>
  );
});


const ageOf = (at: number, now: number): string => {
  const mins = Math.round(Math.max(0, now - at) / 60_000);
  if (mins < 1) return "";
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
};

export const FilesList = memo(function FilesList({ rows, place, onNavigate }: ListProps & { rows: readonly FileRow[] }) {
  const t = useT();
  const words = useLookText(WORDS);
  const now = useMinute();
  if (rows.length === 0) {
    return place === "popover" ? <EmptyState id="studio-files-empty-art" motif="files" size="compact" title={words.noFiles} /> : <QuietLine id="studio-files-empty">{words.noFiles}</QuietLine>;
  }
  const limit = LIMIT[place];
  return (
    <col w="full" gap={1}>
      {rows.slice(0, limit).map((row) => (
        <RailRow
          key={row.id}
          id={`studio-file-${keyOf(row.id)}`}
          glyph={(color) => <DisplayTabIcon kind={row.kind} size={15} color={color} />}
          title={row.title}
          meta={row.tabId ? undefined : ageOf(row.at, now)}
          lit={row.lit}
          onPress={() => {
            onNavigate?.();
            if (row.tabId) minimizedTray.openViewer(row.tabId);
            else if (row.payload) openDisplayPayloadTab(row.payload);
          }}
        />
      ))}
      {rows.length > limit ? (
        <MoreRow
          id="studio-files-more"
          label={t("email.card.showAll", { count: rows.length })}
          onPress={() => {
            onNavigate?.();
            minimizedTray.openSection("files");
          }}
        />
      ) : null}
    </col>
  );
});

const KIND_ICON: Record<string, IconData> = { reminder: Icons.stella.Clock, task: Icons.stella.Wand2, watch: Icons.stella.Eye };

/** Upcoming scheduled tasks, reminders and watches; a row opens Schedule on that entry. */
export const ScheduleList = memo(function ScheduleList({ jobs, place, onNavigate }: ListProps & { jobs: readonly LocalCronJobRecord[] }) {
  const t = useT();
  const words = useLookText(WORDS);
  const now = useMinute();
  if (jobs.length === 0) {
    return place === "popover" ? (
      <EmptyState id="studio-schedule-empty-art" motif="schedule" size="compact" title={t("schedule.emptyTitle")} />
    ) : (
      <QuietLine id="studio-schedule-empty">{words.nothingScheduled}</QuietLine>
    );
  }
  const limit = LIMIT[place];
  return (
    <col w="full" gap={1}>
      {jobs.slice(0, limit).map((job) => (
        <RailRow
          key={job.id}
          id={`studio-schedule-${keyOf(job.id)}`}
          icon={KIND_ICON[getCronTriggerKind(job.payload)] ?? Icons.stella.Clock}
          title={job.name.trim() || t("global.schedule.untitledTask")}
          meta={isEventIdle(job.nextRunAtMs) ? undefined : formatNextRun(job.nextRunAtMs, now)}
          onPress={() => {
            onNavigate?.();
            openScheduleFocused(job.id);
          }}
        />
      ))}
      {jobs.length > limit ? (
        <MoreRow
          id="studio-schedule-more"
          label={t("email.card.showAll", { count: jobs.length })}
          onPress={() => {
            onNavigate?.();
            minimizedTray.openSection("schedule");
          }}
        />
      ) : null}
    </col>
  );
});

/** A list in the collapsed rail's popover: its title, the way to all of it, and the rows scrolling under them. */
export function PopoverList({ title, action, children }: { title: string; action?: { label: string; onPress: () => void }; children: ReactNode }) {
  return (
    <col w="full" pad={8} gap={2}>
      <PopoverTitle title={title} action={action} />
      <col w="full" maxH={372} scrollY>
        {children}
      </col>
    </col>
  );
}

const POP_TITLE = look(11.5, 600, { lh: 1.3, em: 0.012 });
const POP_ACTION = look(11.5, 500, { lh: 1.3 });

function PopoverTitle({ title, action }: { title: string; action?: { label: string; onPress: () => void } }) {
  const t = useTokens();
  const l = studioLook(t);
  return (
    <row w="full" h={28} pl={8} pr={2} align="center" justify="between" gap={8} shrink={false}>
      <text {...POP_TITLE} color={l.head} nowrap truncate>
        {title}
      </text>
      {action ? (
        <box role="button" label={action.label} focusable px={7} py={3} radius={6} hoverFill={l.hover} pressFill={l.press} hoverGroup focusRing={{ width: 2, offset: -1, color: t.c.ring, radius: 6 }} onPress={action.onPress}>
          <text {...POP_ACTION} color={t.c.textWeak} hoverColor={t.c.textStrong} nowrap>
            {action.label}
          </text>
        </box>
      ) : null}
    </row>
  );
}
