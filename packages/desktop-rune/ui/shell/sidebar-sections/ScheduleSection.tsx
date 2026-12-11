import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getCronTriggerKind, isAgentFollowUp, type LocalCronJobRecord, type LocalCronJobUpdatePatch, type LocalCronPayload } from "@stella/contracts/scheduling";
import { formatNextRun, summarizeRunError, summarizeSchedule } from "@stella/contracts/schedule-format";
import { describeEventSource } from "@stella/contracts/schedule-triggers";
import { cronJobOfScheduleRow, scheduleUpdateArgsOf } from "@stella/contracts/schedule-records";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { useI18n, useT } from "@/shared/i18n";
import { useScheduleFocus } from "@/features/schedule/schedule-focus";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { draftOf, editableScheduleOf, sameTiming, scheduleOf, type EveryUnit, type TimingDraft } from "@/shell/sidebar-sections/schedule-editing";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { contextMenu } from "../../chat/context-menu";
import { Button, ConfirmDialog, EmptyState, Icon, IconButton, Icons, Select, TextField, TimeInput, type IconData } from "../../kit";
import { derive, fontSize, look, mixOklch, useTokens, type Tokens, radius } from "../../theme";
import type { Loop } from "../../../host/rune-jsx/props";
import { useTopInset } from "../top-inset";
import { useViewState } from "@/platform/view-state/view-state";
import { UpdatesHeading } from "./UpdatesSection";

type Translate = ReturnType<typeof useT>;

const SUNDAY_MS = Date.UTC(2023, 0, 1, 12);
const SCROLL_ID = "schedule-section";
const XS = look(fontSize.sm, 400);
const TITLE_LOOK = look(fontSize.sm, 500);
const WINDOW_THRESHOLD = 32;
const OVERSCAN_PX = 420;
const WINDOW_MARGIN_PX = 140;
const ROW_GAP = 2;
const EST_ROW_H = 52;
const EST_FAILED_ROW_H = 74;
const EST_HEADING_FIRST_H = 26;
const EST_HEADING_H = 36;
const NO_JOBS: LocalCronJobRecord[] = [];
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_CLOCK_DELAY_MS = 30 * MINUTE_MS;

const scheduleLook = (t: Tokens) =>
  derive(t, "schedule-section", (k) => ({
    iconBoxFill: mixOklch(k.c.foreground, 5, "transparent"),
    hoverFill: mixOklch(k.c.foreground, 4, "transparent"),
    focusFill: mixOklch(k.c.foreground, 9, "transparent"),
    failedBoxFill: mixOklch(k.c.foreground, 5, "transparent"),
  }));

const currentTimeZoneKey = (nowMs: number): string => {
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {}
  return `${tz}|${new Date(nowMs).getTimezoneOffset()}`;
};

const nextLocalMidnightMs = (nowMs: number): number => {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};

const nextScheduleTickDelayMs = (jobs: readonly LocalCronJobRecord[], nowMs: number): number | null => {
  let minDelay = Number.POSITIVE_INFINITY;
  for (const job of jobs) {
    if (!job.enabled || job.waitingSinceMs !== undefined) continue;
    const nextRun = job.nextRunAtMs;
    if (!Number.isFinite(nextRun) || nextRun <= 0) continue;
    const delta = nextRun - nowMs;
    if (delta <= -MINUTE_MS) continue;
    if (delta < MINUTE_MS) {
      // Transitions from "now" to "due" at nextRun + 60_000
      minDelay = Math.min(minDelay, Math.max(1_000, delta + MINUTE_MS + 250));
      continue;
    }
    if (delta < 6 * HOUR_MS) {
      // formatNextRun uses Math.round(delta / MINUTE_MS): changes at (k - 0.5) * MINUTE_MS
      const rem = ((delta - 30_000) % MINUTE_MS + MINUTE_MS) % MINUTE_MS;
      minDelay = Math.min(minDelay, Math.max(1_000, (rem === 0 ? MINUTE_MS : rem) + 250));
      continue;
    }
    // >= 6h: changes when entering the <6h window or at local midnight ("tomorrow" / calendar day)
    const until6h = delta - 6 * HOUR_MS + 500;
    const untilMidnight = nextLocalMidnightMs(nowMs) - nowMs + 1_000;
    minDelay = Math.min(minDelay, Math.max(1_000, Math.min(until6h, untilMidnight)));
  }
  if (!Number.isFinite(minDelay)) return null;
  return Math.min(minDelay, MAX_CLOCK_DELAY_MS);
};

// Bounded TZ/DST-safe cache for summarizeSchedule (avoids constructing Intl.DateTimeFormat per row per render).
let cachedSummaryTzKey = "";
const summaryCache = new Map<string, string>();
const SUMMARY_CACHE_MAX = 2000;

const cachedSummarizeSchedule = (job: LocalCronJobRecord, tzKey: string): string => {
  if (tzKey !== cachedSummaryTzKey) {
    cachedSummaryTzKey = tzKey;
    summaryCache.clear();
  }
  const s = job.schedule;
  const key =
    s.kind === "at"
      ? `a:${s.atMs}`
      : s.kind === "every"
        ? `e:${s.everyMs}`
        : `c:${s.expr}|${s.tz ?? ""}|${job.zone ?? ""}|${job.nextRunAtMs}`;
  const hit = summaryCache.get(key);
  if (hit !== undefined) return hit;
  const value = summarizeSchedule(s, undefined, job.nextRunAtMs, job.zone);
  if (summaryCache.size >= SUMMARY_CACHE_MAX) summaryCache.clear();
  summaryCache.set(key, value);
  return value;
};

const weekdayNames = (locale: string, weekday: "narrow" | "long"): string[] => {
  const format = new Intl.DateTimeFormat(locale, { weekday, timeZone: "UTC" });
  return Array.from({ length: 7 }, (_, day) => format.format(new Date(SUNDAY_MS + day * 86_400_000)));
};

const errorText = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
};

type ScheduleApi = {
  update: (jobId: string, patch: LocalCronJobUpdatePatch) => Promise<unknown>;
  remove: (jobId: string) => Promise<unknown>;
};

const desktopScheduleApi: ScheduleApi = {
  update: async (jobId, patch) => window.desktop?.schedule.updateCronJob({ jobId, patch }),
  remove: async (jobId) => window.desktop?.schedule.removeCronJob({ jobId }),
};

const webRequestId = (action: string): string => `web-${action}-${crypto.randomUUID()}`;

const cloudScheduleApi: ScheduleApi = {
  update: (jobId, patch) => backendClient.call("schedules.update", { requestId: webRequestId("update"), ...scheduleUpdateArgsOf(jobId, patch) }),
  remove: (jobId) => backendClient.call("schedules.remove", { requestId: webRequestId("remove"), scheduleId: jobId }),
};

const ScheduleApiContext = createContext<ScheduleApi>(desktopScheduleApi);

type ScrollFrame = { y: number; h: number; scrollY: number };
const ScrollFrameContext = createContext<{ current: ScrollFrame }>({ current: { y: 0, h: 0, scrollY: 0 } });

const useDesktopSchedules = (enabled: boolean): LocalCronJobRecord[] | undefined => {
  const [jobs, setJobs] = useState<LocalCronJobRecord[] | undefined>(undefined);
  useEffect(() => {
    const api = window.desktop?.schedule;
    if (!api) {
      setJobs(undefined);
      return;
    }
    if (!enabled) return;
    let cancelled = false;
    const load = () =>
      api
        .listCronJobs()
        .then((list) => {
          if (!cancelled) setJobs(list);
        })
        .catch(() => {
          if (!cancelled) setJobs((current) => current ?? []);
        });
    void load();
    const unsubscribe = api.onUpdated(() => void load());
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [enabled]);
  return jobs;
};

const useCloudSchedules = (enabled: boolean): LocalCronJobRecord[] | undefined => {
  const view = useBackendView("schedules.list", enabled ? {} : "skip");
  return useMemo(() => {
    if (!enabled) return undefined;
    if (view.value) return view.value.map(cronJobOfScheduleRow);
    return view.status === "error" ? [] : undefined;
  }, [enabled, view.value, view.status]);
};

const useAllSchedules = (enabled: boolean): { jobs: LocalCronJobRecord[] | undefined; api: ScheduleApi } => {
  const desktop = Boolean(window.desktop?.schedule);
  const desktopJobs = useDesktopSchedules(enabled && desktop);
  const cloudJobs = useCloudSchedules(enabled && !desktop);
  return desktop ? { jobs: desktopJobs, api: desktopScheduleApi } : { jobs: cloudJobs, api: cloudScheduleApi };
};

const KIND_ICON: Record<string, IconData> = { reminder: Icons.stella.Clock, task: Icons.stella.Wand2, watch: Icons.stella.Eye };

const kindLabel = (job: LocalCronJobRecord, t: Translate): string => {
  const kind = getCronTriggerKind(job.payload);
  if (kind === "reminder") return t("schedule.kind.reminder");
  if (kind === "watch") return t("schedule.kind.watch");
  return t("schedule.kind.task");
};

const textOf = (payload: LocalCronPayload): string => {
  if (payload.kind === "notify") return payload.text;
  if (payload.kind === "task" || payload.kind === "agent") return payload.prompt;
  if (payload.kind === "watch") return payload.instructions ?? "";
  return "";
};

const withText = (payload: LocalCronPayload, text: string): LocalCronPayload | null => {
  if (text === textOf(payload)) return null;
  if (payload.kind === "notify") return { kind: "notify", text };
  if (payload.kind === "task" || payload.kind === "agent") return { ...payload, prompt: text };
  if (payload.kind === "watch") return { ...payload, instructions: text };
  return null;
};

const textLabel = (payload: LocalCronPayload, t: Translate): string => (payload.kind === "notify" ? t("schedule.edit.message") : payload.kind === "watch" ? t("schedule.edit.onFound") : t("schedule.edit.task"));

/** A field of the schedule editor: the kit field, Enter saves (single line). */
function EditInput({ id, value, label, onChange, onSubmit, short = false, multiline = false, rows }: { id: string; value: string; label?: string; onChange: (value: string) => void; onSubmit?: () => void; short?: boolean; multiline?: boolean; rows?: number }) {
  return <TextField id={id} value={value} label={label} hideLabel multiline={multiline} rows={rows} width={short ? 72 : undefined} onValueChange={onChange} onSubmit={multiline || !onSubmit ? undefined : () => onSubmit()} />;
}

function Hint({ children }: { children: string }) {
  const t = useTokens();
  return (
    <text {...XS} color={t.c.textWeak} shrink={false} nowrap>
      {children}
    </text>
  );
}

const splitLocal = (local: string): [string, string] => {
  const [date = "", time = ""] = local.split("T");
  return [date, time.slice(0, 5)];
};

function TimingFields({ id, draft, onChange, onSubmit }: { id: string; draft: TimingDraft; onChange: (draft: TimingDraft) => void; onSubmit: () => void }) {
  const { t, locale } = useI18n();
  const [unitOpen, setUnitOpen] = useState(false);
  const tk = useTokens();
  const letters = useMemo(() => weekdayNames(locale, "narrow"), [locale]);
  const names = useMemo(() => weekdayNames(locale, "long"), [locale]);
  if (draft.kind === "at") {
    const [date, time] = splitLocal(draft.local);
    return (
      <row align="center" gap={6}>
        <col grow={1} minW={0}>
          <EditInput id={`${id}-date`} value={date} label={t("schedule.edit.when")} onSubmit={onSubmit} onChange={(next) => onChange({ ...draft, local: `${next}T${time}` })} />
        </col>
        <TimeInput id={`${id}-time`} value={time} label={t("schedule.edit.time")} onValueChange={(next) => onChange({ ...draft, local: `${date}T${next}` })} />
      </row>
    );
  }
  if (draft.kind === "every") {
    return (
      <row align="center" gap={6}>
        <Hint>{t("schedule.edit.every")}</Hint>
        <EditInput id={`${id}-amount`} short value={draft.amount} onSubmit={onSubmit} label={t("schedule.edit.every")} onChange={(amount) => onChange({ kind: "every", unit: draft.unit, amount: amount.replace(/[^\d]/g, "") })} />
        <Select<EveryUnit>
          id={`${id}-unit`}
          value={draft.unit}
          label={t("schedule.edit.unit")}
          hideLabel
          open={unitOpen}
          onOpenChange={setUnitOpen}
          w="fit"
          minW={96}
          onValueChange={(unit) => onChange({ kind: "every", amount: draft.amount, unit })}
          options={[
            { value: "minutes", label: t("schedule.edit.minutes") },
            { value: "hours", label: t("schedule.edit.hours") },
            { value: "days", label: t("schedule.edit.days") },
          ]}
        />
      </row>
    );
  }
  if (draft.kind === "weekly") {
    return (
      <col gap={4}>
        <row role="group" label={t("schedule.edit.days")} gap={4}>
          {letters.map((letter, day) => {
            const on = draft.days.includes(day);
            return (
              <box
                key={day}
                role="button"
                label={names[day]}
                checked={on}
                focusable
                w={28}
                h={28}
                radius={radius.full}
                center
                border={on ? undefined : tk.c.border}
                fill={on ? tk.c.primary : undefined}
                focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.full }}
                onPress={() => onChange({ ...draft, days: on ? draft.days.filter((value) => value !== day) : [...draft.days, day] })}
              >
                <text {...XS} color={on ? tk.c.primaryForeground : tk.c.textBase}>
                  {letter}
                </text>
              </box>
            );
          })}
        </row>
        <row>
          <TimeInput id={`${id}-time`} value={draft.time} label={t("schedule.edit.time")} onValueChange={(time) => onChange({ ...draft, time })} />
        </row>
        {draft.tz ? <Hint>{t("schedule.edit.zone", { zone: draft.tz })}</Hint> : null}
      </col>
    );
  }
  return <EditInput id={`${id}-cron`} value={draft.expr} label={t("schedule.edit.cron")} onSubmit={onSubmit} onChange={(expr) => onChange({ ...draft, expr })} />;
}

function EditField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <col gap={4}>
      <Hint>{label}</Hint>
      {children}
    </col>
  );
}

type EditorDraft = {
  name: string;
  text: string;
  draft: TimingDraft | null;
};

function ScheduleEditor({
  job,
  initialDraft,
  onDraftChange,
  onDone,
}: {
  job: LocalCronJobRecord;
  initialDraft?: EditorDraft;
  onDraftChange: (jobId: string, next: EditorDraft) => void;
  onDone: () => void;
}) {
  const t = useT();
  const tk = useTokens();
  const api = useContext(ScheduleApiContext);
  const editable = editableScheduleOf(job);
  const [name, setNameState] = useState(() => initialDraft?.name ?? job.name);
  const [text, setTextState] = useState(() => initialDraft?.text ?? textOf(job.payload));
  const [draft, setDraftState] = useState<TimingDraft | null>(() =>
    initialDraft !== undefined ? initialDraft.draft : (editable ? draftOf(editable) : null),
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const setName = (next: string) => {
    setNameState(next);
    onDraftChange(job.id, { name: next, text, draft });
  };
  const setText = (next: string) => {
    setTextState(next);
    onDraftChange(job.id, { name, text: next, draft });
  };
  const setDraft = (next: TimingDraft | null) => {
    setDraftState(next);
    onDraftChange(job.id, { name, text, draft: next });
  };

  const save = async () => {
    const timing = !draft || !editable || sameTiming(draft, editable) ? null : scheduleOf(draft);
    if (timing && "error" in timing) {
      setError(t(`schedule.edit.errors.${timing.error}`));
      return;
    }
    const payload = text.trim() ? withText(job.payload, text.trim()) : null;
    const patch: LocalCronJobUpdatePatch = {
      ...(name.trim() && name.trim() !== job.name ? { name: name.trim() } : {}),
      ...(timing ? { schedule: timing.schedule } : {}),
      ...(payload ? { payload } : {}),
    };
    if (Object.keys(patch).length === 0) {
      onDone();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.update(job.id, patch);
      onDone();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <col gap={10} mt={10} mb={4} ml={40}>
      <EditField label={t("schedule.edit.name")}>
        <EditInput id={`schedule-edit-name-${job.id}`} value={name} label={t("schedule.edit.name")} onChange={setName} onSubmit={() => void save()} />
      </EditField>
      {job.payload.kind !== "script" ? (
        <EditField label={textLabel(job.payload, t)}>
          <EditInput id={`schedule-edit-text-${job.id}`} multiline rows={3} value={text} label={textLabel(job.payload, t)} onChange={setText} />
        </EditField>
      ) : null}
      {draft ? (
        <EditField label={t("schedule.edit.when")}>
          <TimingFields id={`schedule-edit-${job.id}`} draft={draft} onChange={setDraft} onSubmit={() => void save()} />
        </EditField>
      ) : null}
      {error ? (
        <text {...XS} color={tk.c.destructive}>
          {error}
        </text>
      ) : null}
      <row justify="end" gap={6}>
        <Button id={`schedule-edit-cancel-${job.id}`} size="sm" disabled={saving} onPress={onDone}>{t("schedule.edit.cancel")}</Button>
        <Button id={`schedule-edit-save-${job.id}`} size="sm" variant="primary" busy={saving} onPress={() => void save()}>{t("schedule.edit.save")}</Button>
      </row>
    </col>
  );
}

/** A schedule's row action: a kit icon button. */
function ItemIconButton({ id, label, icon, disabled, expanded, onPress }: { id: string; label: string; icon: IconData; disabled: boolean; expanded?: boolean; onPress: () => void }) {
  return <IconButton id={id} icon={icon} label={label} size="sm" disabled={disabled} expanded={expanded} onPress={onPress} />;
}

/**
 * A failed run reads as one line under the schedule's name. The raw error (exit status, stderr, a code
 * frame or stack trace) is for a terminal, so it waits behind a press, in a bounded box that scrolls.
 */
function FailedRun({ id, error, open, onToggle }: { id: string; error: string; open: boolean; onToggle: () => void }) {
  const t = useT();
  const tk = useTokens();
  const l = scheduleLook(tk);
  const summary = useMemo(() => (open ? summarizeRunError(error) : ""), [open, error]);
  const raw = useMemo(() => (open ? error.trim() : ""), [open, error]);
  return (
    <col ml={40} pt={2} minW={0} align="start">
      <row
        id={id}
        role="button"
        label={t("schedule.lastFailed")}
        expanded={open}
        focusable
        cursor="pointer"
        align="center"
        gap={3}
        h={18}
        maxW="full"
        radius={radius.xs}
        focusRing={{ width: 2, offset: 1, color: tk.c.ring, radius: radius.xs }}
        onPress={onToggle}
      >
        <text {...XS} color={tk.c.destructive} nowrap truncate>
          {t("schedule.lastFailed")}
        </text>
        <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={12} strokeWidth={2} color={tk.c.destructive} />
      </row>
      {open ? (
        <col id={`${id}-details`} w="full" gap={6} pt={6} pb={2} pr={4} minW={0}>
          {summary && summary !== raw ? (
            <text {...XS} color={tk.c.textBase} selectable>
              {summary}
            </text>
          ) : null}
          <col w="full" maxH={160} scrollY minW={0} px={10} py={8} radius={radius.md} fill={l.failedBoxFill}>
            <text family="mono" size={fontSize.xs} lineHeight={16} color={tk.c.textWeak} selectable>
              {raw}
            </text>
          </col>
        </col>
      ) : null}
    </col>
  );
}

const FOCUS_PULSE: Loop = { kind: "sequence", period: 2.4, times: 1, frames: [{ at: 0, opacity: 1 }, { at: 0.45, opacity: 1 }, { at: 1, opacity: 0 }] };

const ScheduleItem = memo(function ScheduleItem({
  job,
  nowMs,
  tzKey,
  editing,
  editorDraft,
  onEditorDraftChange,
  failedOpen,
  onToggleFailed,
  focusedAt,
  scrollOnFocus,
  onEdit,
  onEditDone,
  onMeasure,
}: {
  job: LocalCronJobRecord;
  nowMs: number;
  tzKey: string;
  editing: boolean;
  editorDraft?: EditorDraft;
  onEditorDraftChange: (jobId: string, next: EditorDraft) => void;
  failedOpen: boolean;
  onToggleFailed: (jobId: string) => void;
  focusedAt: number | null;
  scrollOnFocus: boolean;
  onEdit: (id: string) => void;
  onEditDone: () => void;
  onMeasure?: (id: string, height: number) => void;
}) {
  const t = useT();
  const tk = useTokens();
  const l = scheduleLook(tk);
  const frame = useContext(ScrollFrameContext);
  const layout = useRef<{ y: number; h: number } | null>(null);
  const scrolledFocusRef = useRef<number | null>(null);
  useEffect(() => {
    if (!scrollOnFocus || focusedAt === null || !layout.current) return;
    if (scrolledFocusRef.current === focusedAt) return;
    scrolledFocusRef.current = focusedAt;
    const panel = frame.current;
    const target = panel.scrollY + layout.current.y - panel.y - (panel.h - layout.current.h) / 2;
    void stella.engine.scroll.to(SCROLL_ID, Math.max(0, target), { animate: true });
  }, [scrollOnFocus, focusedAt, frame]);
  const [flash, setFlash] = useState<number | null>(null);
  const flashedFocusRef = useRef<number | null>(null);
  useEffect(() => {
    if (focusedAt === null || flashedFocusRef.current === focusedAt) return;
    flashedFocusRef.current = focusedAt;
    setFlash(focusedAt);
    const timer = setTimeout(() => setFlash(null), FOCUS_PULSE.period * 1000);
    return () => clearTimeout(timer);
  }, [focusedAt]);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const kind = getCronTriggerKind(job.payload);
  const on = job.payload.kind === "watch" ? job.payload.on : undefined;
  const cadence = on ? describeEventSource(on) : cachedSummarizeSchedule(job, tzKey);
  const nextRun = job.enabled && job.waitingSinceMs === undefined ? formatNextRun(job.nextRunAtMs, nowMs) : "";
  const local = job.id.startsWith("cron:");
  const where =
    local || (job.payload.kind === "watch" && job.payload.scriptPath)
      ? t("schedule.runsOnComputer")
      : job.runsOn === "computer"
        ? t("schedule.runsOnYourComputer")
        : job.runsOn === "either"
          ? t("schedule.runsOnComputerOrCloud")
        : job.payload.kind === "watch"
          ? t("schedule.runsInCloud")
          : null;
  const waiting = job.enabled && job.waitingSinceMs !== undefined;
  const route = job.payload.kind === "watch" || job.payload.kind === "task" ? (job.payload.route === "agent" ? t("schedule.toAgent") : t("schedule.toStella")) : null;
  const once = job.payload.kind === "watch" && job.payload.once ? t("schedule.once") : null;
  const detail = [kindLabel(job, t), cadence, waiting ? t("schedule.waiting") : !job.enabled ? t("schedule.paused") : nextRun ? t("schedule.next", { when: nextRun }) : null, where, route, once].filter(Boolean).join(" · ");

  const api = useContext(ScheduleApiContext);
  const act = async (action: () => Promise<unknown> | undefined) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const toggle = () => void act(() => api.update(job.id, { enabled: !job.enabled }));
  const startEdit = () => onEdit(job.id);
  const pauseLabel = job.enabled ? t("schedule.pause") : t("schedule.resume");
  const hookUrl = job.payload.kind === "watch" && job.payload.on?.source === "webhook" ? job.payload.on.url : undefined;
  const [copied, setCopied] = useState(false);
  const copyHookUrl = () => {
    if (hookUrl) void copyTextToClipboard(hookUrl).then(setCopied);
  };
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <col
      id={`schedule-item-${job.id}`}
      role="listitem"
      pt={8}
      pb={8}
      pl={10}
      pr={6}
      radius={radius.xl}
      hover={l.hoverFill}
      hoverGroup
      motion={{ dur: 0.12 }}
      opacity={busy ? 0.7 : 1}
      onLayout={(r) => {
        layout.current = { y: r.y, h: r.h };
        onMeasure?.(job.id, r.h);
      }}
      onContextMenu={contextMenu(() => [
        [
          ...(hookUrl ? [{ label: t("contextMenu.copyLink"), run: copyHookUrl }] : []),
          { label: pauseLabel, enabled: !busy, run: toggle },
          { label: t("schedule.edit.title"), enabled: !busy, run: editing ? onEditDone : startEdit },
        ],
        [{ label: t("schedule.delete"), enabled: !busy, run: () => setConfirmDelete(true) }],
      ])}
    >
      {flash !== null ? <box key={flash} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.xl} fill={l.focusFill} inert loop={FOCUS_PULSE} /> : null}
      <row align="center" gap={12} minH={28}>
        <box w={28} h={28} radius={radius.md} center shrink={false} fill={l.iconBoxFill}>
          <Icon icon={KIND_ICON[kind] ?? Icons.stella.Clock} size={15} strokeWidth={1.75} color={tk.c.textBase} />
        </box>
        <col grow={1} minW={0}>
          <text {...TITLE_LOOK} color={job.enabled ? tk.c.textStrong : tk.c.textBase} nowrap truncate>
            {job.name}
          </text>
          <text {...XS} pt={1} color={tk.c.textWeak} nowrap truncate title={detail}>
            {detail}
          </text>
        </col>
        <row align="center" gap={2} shrink={false} hoverOpacity={confirmDelete ? undefined : [0, 1]} opacity={confirmDelete ? 1 : undefined} motion={{ dur: 0.12 }}>
          {hookUrl ? <ItemIconButton id={`schedule-copy-link-${job.id}`} label={t("contextMenu.copyLink")} icon={copied ? Icons.stella.Check : Icons.stella.Copy} disabled={false} onPress={copyHookUrl} /> : null}
          <ItemIconButton id={`schedule-pause-${job.id}`} label={pauseLabel} icon={job.enabled ? Icons.stella.Pause : Icons.stella.Play} disabled={busy} onPress={toggle} />
          <ItemIconButton id={`schedule-edit-${job.id}`} label={t("schedule.edit.title")} icon={Icons.stella.Pencil} disabled={busy} expanded={editing} onPress={editing ? onEditDone : startEdit} />
          <ItemIconButton id={`schedule-delete-${job.id}`} label={t("schedule.delete")} icon={Icons.stella.Trash2} disabled={busy} onPress={() => setConfirmDelete(true)} />
        </row>
      </row>
      {job.lastError ? <FailedRun id={`schedule-failed-${job.id}`} error={job.lastError} open={failedOpen} onToggle={() => onToggleFailed(job.id)} /> : null}
      {error ? (
        <text {...XS} pt={2} ml={40} color={tk.c.destructive} nowrap truncate title={error}>
          {error}
        </text>
      ) : null}
      <ConfirmDialog
        id={`schedule-delete-dialog-${job.id}`}
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t("schedule.deleteTitle", { name: job.name })}
        body={t("schedule.deleteBody")}
        confirmLabel={t("schedule.delete")}
        onConfirm={() => api.remove(job.id)}
      />
      {editing ? <ScheduleEditor job={job} initialDraft={editorDraft} onDraftChange={onEditorDraftChange} onDone={onEditDone} /> : null}
    </col>
  );
});

type VirtualEntry =
  | { kind: "heading"; key: string; label: string; first: boolean }
  | { kind: "agents"; key: string; first: boolean }
  | { kind: "job"; key: string; job: LocalCronJobRecord };

/**
 * The heading of the agents' own follow-ups (a task's timer to retry or check back on its work), which are kept
 * apart from the user's schedules and folded away until opened.
 */
function AgentFollowUpsHeading({ count, open, first, onToggle }: { count: number; open: boolean; first: boolean; onToggle: () => void }) {
  const t = useT();
  const tk = useTokens();
  return (
    <row
      id="schedule-agent-follow-ups"
      role="button"
      label={t("schedule.agentFollowUps")}
      expanded={open}
      focusable
      cursor="pointer"
      align="center"
      gap={4}
      mt={first ? 0 : 10}
      mb={4}
      mx={4}
      radius={radius.xs}
      focusRing={{ width: 2, offset: 1, color: tk.c.ring, radius: radius.xs }}
      onPress={onToggle}
    >
      <text {...look(fontSize.xs, 500, { em: 0.02 })} color={tk.c.textWeak} nowrap truncate>
        {`${t("schedule.agentFollowUps")} · ${count}`}
      </text>
      <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={12} strokeWidth={2} color={tk.c.textMuted} />
    </row>
  );
}

const findOffsetIndex = (offsets: readonly number[], target: number): number => {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid]! <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

/** desktop-ui's `ScheduleSection`: upcoming and paused schedules, each with pause, edit and delete. */
export function ScheduleSection({ active, compact = false }: { active: boolean; compact?: boolean }) {
  const t = useT();
  const { hasConnectedAccount } = useAuthSessionState();
  const desktop = Boolean(window.desktop?.schedule);
  const { jobs, api } = useAllSchedules(active && (hasConnectedAccount || desktop));
  const [editing, setEditing] = useState<string | null>(null);
  const editorDraftsRef = useRef<Map<string, EditorDraft>>(new Map());
  const [expandedFailedIds, setExpandedFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const focus = useScheduleFocus();
  const handledFocusRef = useRef<string | null>(null);
  const [activeFlash, setActiveFlash] = useState<{ scheduleId: string; at: number } | null>(null);
  const frame = useRef<ScrollFrame>({ y: 0, h: compact ? 520 : 840, scrollY: 0 });
  const heightsRef = useRef<Map<string, number>>(new Map());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [range, setRange] = useState<[number, number]>([0, 28]);
  const inset = useTopInset();
  const [clock, setClock] = useState(() => {
    const now = Date.now();
    return { nowMs: now, tzKey: currentTimeZoneKey(now) };
  });

  const [agentsOpen, setAgentsOpen] = useViewState("schedule.agent-follow-ups.open", false);
  const { running, paused, agentJobs } = useMemo(() => {
    const list = (jobs ?? []).filter((job) => !(job.schedule.kind === "at" && !(job.payload.kind === "watch" && job.payload.on) && !job.enabled && job.lastRunAtMs !== undefined && job.lastRunAtMs >= job.schedule.atMs && job.lastStatus !== "error" && !job.lastError));
    const own = list.filter((job) => !isAgentFollowUp(job));
    return {
      running: own.filter((job) => job.enabled).sort((a, b) => a.nextRunAtMs - b.nextRunAtMs),
      paused: own.filter((job) => !job.enabled).sort((a, b) => b.updatedAt - a.updatedAt),
      // An agent's own follow-ups: next due first, paused ones after.
      agentJobs: list
        .filter(isAgentFollowUp)
        .sort((a, b) => (a.enabled === b.enabled ? (a.enabled ? a.nextRunAtMs - b.nextRunAtMs : b.updatedAt - a.updatedAt) : a.enabled ? -1 : 1)),
    };
  }, [jobs]);
  const shownAgentJobs = agentsOpen ? agentJobs : NO_JOBS;
  const toggleAgents = useCallback(() => setAgentsOpen((open) => !open), [setAgentsOpen]);

  const totalJobs = running.length + paused.length + shownAgentJobs.length;
  const windowed = totalJobs > WINDOW_THRESHOLD;

  const virtualEntries = useMemo<VirtualEntry[]>(() => {
    if (!windowed) return [];
    const out: VirtualEntry[] = [];
    if (running.length > 0) {
      out.push({ kind: "heading", key: "heading-upcoming", label: t("schedule.upcoming"), first: true });
      for (const job of running) out.push({ kind: "job", key: job.id, job });
    }
    if (paused.length > 0) {
      out.push({ kind: "heading", key: "heading-paused", label: t("schedule.pausedHeading"), first: running.length === 0 });
      for (const job of paused) out.push({ kind: "job", key: job.id, job });
    }
    if (agentJobs.length > 0) {
      out.push({ kind: "agents", key: "heading-agents", first: out.length === 0 });
      for (const job of shownAgentJobs) out.push({ kind: "job", key: job.id, job });
    }
    return out;
  }, [windowed, running, paused, agentJobs, shownAgentJobs, t]);

  const { offsets, totalHeight } = useMemo(() => {
    if (!windowed || virtualEntries.length === 0) return { offsets: [] as number[], totalHeight: 0 };
    // measureVersion forces recompute when measured heights change meaningfully
    void measureVersion;
    const heights = heightsRef.current;
    const pos = new Array<number>(virtualEntries.length);
    let y = 0;
    for (let i = 0; i < virtualEntries.length; i++) {
      pos[i] = y;
      const entry = virtualEntries[i]!;
      const h =
        entry.kind !== "job"
          ? (entry.first ? EST_HEADING_FIRST_H : EST_HEADING_H)
          : (heights.get(entry.key) ?? (entry.job.lastError ? EST_FAILED_ROW_H : EST_ROW_H));
      y += h + ROW_GAP;
    }
    return { offsets: pos, totalHeight: Math.max(0, y - ROW_GAP) };
  }, [windowed, virtualEntries, measureVersion]);

  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const entriesLenRef = useRef(virtualEntries.length);
  entriesLenRef.current = virtualEntries.length;

  const syncWindow = useCallback((force = false) => {
    const pos = offsetsRef.current;
    const len = entriesLenRef.current;
    if (len === 0 || pos.length === 0) return;
    const scrollY = frame.current.scrollY;
    const viewH = frame.current.h > 0 ? frame.current.h : (compact ? 520 : 840);
    const needStart = findOffsetIndex(pos, Math.max(0, scrollY - WINDOW_MARGIN_PX));
    const needEnd = Math.min(len - 1, findOffsetIndex(pos, scrollY + viewH + WINDOW_MARGIN_PX) + 1);
    setRange((prev) => {
      if (!force && prev[0] <= needStart && prev[1] >= needEnd && prev[1] < len) {
        return prev;
      }
      const start = findOffsetIndex(pos, Math.max(0, scrollY - OVERSCAN_PX));
      const end = Math.min(len - 1, findOffsetIndex(pos, scrollY + viewH + OVERSCAN_PX) + 1);
      return prev[0] === start && prev[1] === end ? prev : [start, end];
    });
  }, [compact]);

  useEffect(() => {
    if (windowed) syncWindow(true);
  }, [windowed, offsets, syncWindow]);

  // Consume each deep-link focus (scheduleId, at) exactly once so scrolling away never snaps back.
  useEffect(() => {
    if (!active || !focus?.scheduleId) return;
    const token = `${focus.scheduleId}:${focus.at}`;
    if (handledFocusRef.current === token) return;
    // A deep link to an agent's follow-up opens their group first; this runs again once it is open.
    if (!agentsOpen && agentJobs.some((job) => job.id === focus.scheduleId)) {
      setAgentsOpen(true);
      return;
    }
    if (windowed) {
      const idx = virtualEntries.findIndex((entry) => entry.kind === "job" && entry.key === focus.scheduleId);
      if (idx < 0) return;
      handledFocusRef.current = token;
      setActiveFlash({ scheduleId: focus.scheduleId, at: focus.at });
      const y = offsetsRef.current[idx] ?? 0;
      const viewH = frame.current.h > 0 ? frame.current.h : (compact ? 520 : 840);
      const target = Math.max(0, y - (viewH - EST_ROW_H) / 2);
      frame.current.scrollY = target;
      syncWindow(true);
      void stella.engine.scroll.to(SCROLL_ID, target, { animate: true });
      return;
    }
    if (jobs === undefined) return;
    const exists = running.some((j) => j.id === focus.scheduleId) || paused.some((j) => j.id === focus.scheduleId) || shownAgentJobs.some((j) => j.id === focus.scheduleId);
    if (!exists) return;
    handledFocusRef.current = token;
    setActiveFlash({ scheduleId: focus.scheduleId, at: focus.at });
  }, [active, windowed, focus, jobs, running, paused, agentsOpen, agentJobs, shownAgentJobs, setAgentsOpen, virtualEntries, compact, syncWindow]);

  useEffect(() => {
    if (!activeFlash) return;
    const timer = setTimeout(() => setActiveFlash(null), FOCUS_PULSE.period * 1000);
    return () => clearTimeout(timer);
  }, [activeFlash]);

  const visibleRunningJobs = useMemo(() => {
    if (!windowed) return running;
    const [rawStart, rawEnd] = range;
    const start = Math.max(0, Math.min(rawStart, virtualEntries.length));
    const end = Math.max(start, Math.min(rawEnd + 1, virtualEntries.length));
    const out: LocalCronJobRecord[] = [];
    for (let i = start; i < end; i++) {
      const entry = virtualEntries[i];
      if (entry?.kind === "job" && entry.job.enabled) out.push(entry.job);
    }
    return out;
  }, [windowed, running, range, virtualEntries]);

  // Single deadline-driven clock for visible schedules, paused when inactive or window hidden,
  // and immediately refreshed on visibilitychange / focus (timezone & DST safe).
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshNow = () => {
      const now = Date.now();
      const tzKey = currentTimeZoneKey(now);
      setClock((prev) => (prev.nowMs === now && prev.tzKey === tzKey ? prev : { nowMs: now, tzKey }));
    };
    const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";
    const scheduleNext = (now: number) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!isVisible()) return;
      const delay = nextScheduleTickDelayMs(visibleRunningJobs, now);
      if (delay === null) return;
      timer = setTimeout(() => {
        timer = null;
        const tickNow = Date.now();
        const tzKey = currentTimeZoneKey(tickNow);
        setClock({ nowMs: tickNow, tzKey });
        scheduleNext(tickNow);
      }, delay);
    };
    const now = Date.now();
    const tzKey = currentTimeZoneKey(now);
    setClock((prev) => (Math.abs(now - prev.nowMs) < 1_000 && prev.tzKey === tzKey ? prev : { nowMs: now, tzKey }));
    scheduleNext(now);
    const onWake = () => {
      if (!isVisible()) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      refreshNow();
      scheduleNext(Date.now());
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onWake);
    if (typeof window !== "undefined") window.addEventListener("focus", onWake);
    return () => {
      if (timer !== null) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onWake);
      if (typeof window !== "undefined") window.removeEventListener("focus", onWake);
    };
  }, [active, visibleRunningJobs]);

  const handleEditorDraftChange = useCallback((jobId: string, next: EditorDraft) => {
    editorDraftsRef.current.set(jobId, next);
  }, []);
  const startEdit = useCallback((id: string) => {
    setEditing((prev) => {
      if (prev && prev !== id) editorDraftsRef.current.delete(prev);
      return id;
    });
  }, []);
  const closeEditor = useCallback(() => {
    setEditing((prev) => {
      if (prev) editorDraftsRef.current.delete(prev);
      return null;
    });
  }, []);
  const toggleFailed = useCallback((jobId: string) => {
    setExpandedFailedIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }, []);
  const measureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (measureTimerRef.current !== null) clearTimeout(measureTimerRef.current);
    },
    [],
  );
  const handleMeasure = useCallback((id: string, h: number) => {
    if (!Number.isFinite(h) || h <= 0) return;
    const prev = heightsRef.current.get(id);
    if (prev !== undefined && Math.abs(prev - h) <= 2) return;
    heightsRef.current.set(id, h);
    if (measureTimerRef.current === null) {
      measureTimerRef.current = setTimeout(() => {
        measureTimerRef.current = null;
        setMeasureVersion((v) => v + 1);
      }, 60);
    }
  }, []);

  if (!active) return null;

  const emptySize = compact ? "compact" : "regular";
  if (!hasConnectedAccount && !desktop) return <EmptyState id="schedule-signed-out" motif="schedule" size={emptySize} title={t("schedule.signedOutTitle")} body={t("schedule.signedOutBody")} />;
  if (jobs === undefined) return null;
  if (running.length === 0 && paused.length === 0 && agentJobs.length === 0) return <EmptyState id="schedule-empty" motif="schedule" size={emptySize} title={t("schedule.emptyTitle")} body={t("schedule.emptyBody")} />;

  const renderList = (list: LocalCronJobRecord[], id: string) => (
    <col id={id} role="list" gap={ROW_GAP}>
      {list.map((job) => (
        <ScheduleItem
          key={job.id}
          job={job}
          nowMs={clock.nowMs}
          tzKey={clock.tzKey}
          editing={editing === job.id}
          editorDraft={editing === job.id ? editorDraftsRef.current.get(job.id) : undefined}
          onEditorDraftChange={handleEditorDraftChange}
          failedOpen={expandedFailedIds.has(job.id)}
          onToggleFailed={toggleFailed}
          focusedAt={activeFlash?.scheduleId === job.id && active ? activeFlash.at : null}
          scrollOnFocus
          onEdit={startEdit}
          onEditDone={closeEditor}
        />
      ))}
    </col>
  );

  const renderWindowed = () => {
    const start = Math.max(0, Math.min(range[0], virtualEntries.length - 1));
    const end = Math.max(start, Math.min(range[1], virtualEntries.length - 1));
    const topSpacer = offsets[start] ?? 0;
    const lastEntry = virtualEntries[end];
    const lastH =
      lastEntry && lastEntry.kind !== "job"
        ? (lastEntry.first ? EST_HEADING_FIRST_H : EST_HEADING_H)
        : lastEntry
          ? (heightsRef.current.get(lastEntry.key) ?? (lastEntry.job.lastError ? EST_FAILED_ROW_H : EST_ROW_H))
          : 0;
    const renderedBottom = (offsets[end] ?? 0) + lastH;
    const bottomSpacer = Math.max(0, totalHeight - renderedBottom);
    const slice = virtualEntries.slice(start, end + 1);
    return (
      <col id="schedule-upcoming" role="list" gap={ROW_GAP}>
        {topSpacer > 0 ? <box h={topSpacer} shrink={false} inert /> : null}
        {slice.map((entry) =>
          entry.kind === "heading" ? (
            <UpdatesHeading key={entry.key} first={entry.first}>
              {entry.label}
            </UpdatesHeading>
          ) : entry.kind === "agents" ? (
            <AgentFollowUpsHeading key={entry.key} count={agentJobs.length} open={agentsOpen} first={entry.first} onToggle={toggleAgents} />
          ) : (
            <ScheduleItem
              key={entry.key}
              job={entry.job}
              nowMs={clock.nowMs}
              tzKey={clock.tzKey}
              editing={editing === entry.key}
              editorDraft={editing === entry.key ? editorDraftsRef.current.get(entry.key) : undefined}
              onEditorDraftChange={handleEditorDraftChange}
              failedOpen={expandedFailedIds.has(entry.key)}
              onToggleFailed={toggleFailed}
              focusedAt={activeFlash?.scheduleId === entry.key && active ? activeFlash.at : null}
              scrollOnFocus={false}
              onEdit={startEdit}
              onEditDone={closeEditor}
              onMeasure={handleMeasure}
            />
          ),
        )}
        {bottomSpacer > 0 ? <box h={bottomSpacer} shrink={false} inert /> : null}
      </col>
    );
  };

  return (
    <ScheduleApiContext.Provider value={api}>
      <ScrollFrameContext.Provider value={frame}>
        <col
          id={SCROLL_ID}
          grow={1}
          minH={0}
          scrollY
          gap={4}
          pt={14 + inset}
          px={14}
          pb={20}
          onLayout={(r) => {
            const changed = Math.abs(frame.current.h - r.h) > 1;
            frame.current = { ...frame.current, y: r.y, h: r.h };
            if (windowed && changed) syncWindow();
          }}
          onScroll={(p) => {
            frame.current = { ...frame.current, scrollY: p.y };
            if (windowed) syncWindow();
          }}
        >
          {windowed ? (
            renderWindowed()
          ) : (
            <>
              {running.length > 0 ? (
                <>
                  <UpdatesHeading first>{t("schedule.upcoming")}</UpdatesHeading>
                  {renderList(running, "schedule-upcoming")}
                </>
              ) : null}
              {paused.length > 0 ? (
                <>
                  <UpdatesHeading first={running.length === 0}>{t("schedule.pausedHeading")}</UpdatesHeading>
                  {renderList(paused, "schedule-paused")}
                </>
              ) : null}
              {agentJobs.length > 0 ? (
                <>
                  <AgentFollowUpsHeading count={agentJobs.length} open={agentsOpen} first={running.length === 0 && paused.length === 0} onToggle={toggleAgents} />
                  {agentsOpen ? renderList(agentJobs, "schedule-agent-jobs") : null}
                </>
              ) : null}
            </>
          )}
        </col>
      </ScrollFrameContext.Provider>
    </ScheduleApiContext.Provider>
  );
}
