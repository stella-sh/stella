import { useScheduleDetailsDialog } from "./schedule-details-dialog.styles";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type {
  LocalCronJobRecord,
  LocalCronSchedule,
  LocalHeartbeatConfigRecord,
  ScheduleToolAffectedRef,
} from "@stella/contracts/scheduling";
import { describeScheduleTiming } from "@stella/contracts/schedule-format";
import { scheduleTimingText } from "@stella/contracts/schedule-notice";
import type { ScheduleEventSource, WebhookVerifyType } from "@stella/contracts/schedule-triggers";
import { splitFastMode } from "@stella/contracts/agent-engine";
import type { ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { getModelPickerDisplayLabel } from "@/global/settings/lib/model-defaults";
import { eventSourceText, localizeTimingClocks, nextRunText } from "@/shell/sidebar-sections/schedule-labels";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useI18n, useT, useTPlural } from "@/shared/i18n";
import { Button, Button as KitButton, ConfirmDialog, Dialog, DialogBody, DialogCloseButton, DialogDescription, DialogHeader, DialogTitle, Icons } from "../../kit";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_TICK_DELAY_MS = 30 * MINUTE_MS;

const nextDialogTickDelayMs = (rows: readonly DialogRow[], nowMs: number): number | null => {
  let minDelay = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (!row.enabled || !Number.isFinite(row.nextRunAtMs) || row.nextRunAtMs <= 0) continue;
    const delta = row.nextRunAtMs - nowMs;
    if (delta <= -MINUTE_MS) continue;
    if (delta < MINUTE_MS) {
      minDelay = Math.min(minDelay, Math.max(1_000, delta + MINUTE_MS + 250));
    } else if (delta < 6 * HOUR_MS) {
      const rem = ((delta - 30_000) % MINUTE_MS + MINUTE_MS) % MINUTE_MS;
      minDelay = Math.min(minDelay, Math.max(1_000, (rem === 0 ? MINUTE_MS : rem) + 250));
    } else {
      const d = new Date(nowMs);
      const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      minDelay = Math.min(minDelay, Math.max(1_000, Math.min(delta - 6 * HOUR_MS + 500, nextMidnight - nowMs + 1_000)));
    }
  }
  return Number.isFinite(minDelay) ? Math.min(minDelay, MAX_TICK_DELAY_MS) : null;
};

type DialogRow = {
  kind: "cron" | "heartbeat";
  id: string;
  name: string;
  enabled: boolean;
  nextRunAtMs: number;
  schedule?: LocalCronSchedule;
  zone?: string;
  on?: ScheduleEventSource;
  model?: string;
  conversationId?: string;
};

type Translate = ReturnType<typeof useT>;
type TimingI18n = Parameters<typeof scheduleTimingText>[1];
const webhookVerifyText = (verify: { type: WebhookVerifyType; header?: string }, t: Translate): string => {
  const method = t(`global.schedule.webhookVerify.methods.${verify.type}`);
  return verify.header && (verify.type === "hmac" || verify.type === "token")
    ? t("global.schedule.webhookVerify.withHeader", { method, header: verify.header })
    : t("global.schedule.webhookVerify.plain", { method });
};

const recurrenceText = (row: DialogRow, nowMs: number, i18n: TimingI18n): string => {
  if (row.on) return eventSourceText(row.on, i18n.t);
  if (!row.schedule) return "";
  return scheduleTimingText(
    localizeTimingClocks(
      describeScheduleTiming(row.schedule, {
        nowMs,
        nextRunAtMs: row.nextRunAtMs,
        ...(row.zone ? { zone: row.zone } : {}),
      }),
      i18n.locale,
    ),
    i18n,
  );
};

const modelText = (model: string, t: Translate): string => {
  const [reference, effort] = splitFastMode(model).reference.split(/:(?=(?:low|medium|high|xhigh|max)$)/u) as [string, ReasoningEffortLevel?];
  const name = /^claude(-code)?$/u.test(reference) ? "Claude Code" : getModelPickerDisplayLabel(reference, new Map()).replace(/^.* · /u, "");
  const label = name.slice(name.indexOf("/") + 1);
  return effort ? `${label} ${t(`settings.reasoningEffort.${effort}`)}` : label;
};

const cronToRow = (record: LocalCronJobRecord, t: Translate): DialogRow => {
  const { payload } = record;
  const on = payload.kind === "watch" ? payload.on : undefined;
  const model =
    (payload.kind === "task" || payload.kind === "watch") && (payload.threadId || payload.route === "agent") ? payload.model : undefined;
  return {
    kind: "cron",
    id: record.id,
    name: record.name?.trim() || t("global.schedule.untitledTask"),
    enabled: record.enabled,
    nextRunAtMs: record.nextRunAtMs,
    ...(on ? { on } : { schedule: record.schedule }),
    ...(record.zone ? { zone: record.zone } : {}),
    ...(model ? { model: modelText(model, t) } : {}),
    conversationId: record.conversationId,
  };
};

const heartbeatToRow = (
  record: LocalHeartbeatConfigRecord,
  t: Translate,
): DialogRow => ({
  kind: "heartbeat",
  id: record.id,
  name: (() => {
    const prompt = record.prompt?.trim();
    if (!prompt) return t("global.schedule.checkIn");
    return prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt;
  })(),
  enabled: record.enabled,
  nextRunAtMs: record.nextRunAtMs,
  ...(record.intervalMs > 0 ? { schedule: { kind: "every" as const, everyMs: record.intervalMs } } : {}),
  conversationId: record.conversationId,
});

function useResolvedRows(
  affectedRefs: ReadonlyArray<ScheduleToolAffectedRef>,
  open: boolean,
): { rows: DialogRow[]; refreshTick: number; bumpRefresh: () => void } {
  const t = useT();
  const [rows, setRows] = useState<DialogRow[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!open || affectedRefs.length === 0 || !window.desktop?.schedule) {
      setRows([]);
      return;
    }
    const api = window.desktop.schedule;
    let cancelled = false;
    const run = async () => {
      try {
        const [crons, heartbeats] = await Promise.all([
          api.listCronJobs(),
          api.listHeartbeats(),
        ]);
        if (cancelled) return;
        const cronById = new Map(crons.map((cron) => [cron.id, cron]));
        const heartbeatById = new Map(
          heartbeats.map((heartbeat) => [heartbeat.id, heartbeat]),
        );
        const next: DialogRow[] = [];
        for (const ref of affectedRefs) {
          if (ref.kind === "cron") {
            const found = cronById.get(ref.id);
            if (found) next.push(cronToRow(found, t));
            continue;
          }
          const found = heartbeatById.get(ref.id);
          if (found) next.push(heartbeatToRow(found, t));
        }
        setRows(next);
      } catch {
        if (cancelled) return;
        setRows([]);
      }
    };
    void run();
    const unsubscribe = api.onUpdated(() => {
      void run();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [open, affectedRefs, refreshTick, t]);

  const bumpRefresh = useCallback(() => setRefreshTick((tick) => tick + 1), []);
  return { rows, refreshTick, bumpRefresh };
}

function useNowTick(active: boolean, rows: readonly DialogRow[]): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    let timer: number | null = null;
    const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";
    const schedule = (current: number) => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (!isVisible()) return;
      const delay = nextDialogTickDelayMs(rows, current);
      if (delay === null) return;
      timer = window.setTimeout(() => {
        timer = null;
        const next = Date.now();
        setNow(next);
        schedule(next);
      }, delay);
    };
    const start = Date.now();
    setNow(start);
    schedule(start);
    const onWake = () => {
      if (!isVisible()) {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        return;
      }
      const next = Date.now();
      setNow(next);
      schedule(next);
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [active, rows]);
  return now;
}

type RowActionsState = {
  busy: "none" | "run" | "pause" | "resume" | "delete";
  error?: string;
};

const initialActionState: RowActionsState = { busy: "none" };

const ScheduleDialogRow = memo(function ScheduleDialogRow({
  row,
  nowMs,
  onMutation,
}: {
  row: DialogRow;
  nowMs: number;
  onMutation: () => void;
}) {
  const s = useScheduleDetailsDialog();
  const { t, tPlural, locale } = useI18n();
  const recurrence = useMemo(() => recurrenceText(row, nowMs, { t, tPlural, locale }), [row, nowMs, t, tPlural, locale]);
  const [state, setState] = useState<RowActionsState>(initialActionState);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const api = window.desktop?.schedule;

  const callMutation = async (
    busy: RowActionsState["busy"],
    fn: () => Promise<unknown>,
  ) => {
    if (!api) return;
    setState({ busy });
    try {
      await fn();
      setState(initialActionState);
      onMutation();
    } catch (error) {
      setState({
        busy: "none",
        error:
          error instanceof Error
            ? error.message
            : t("global.schedule.actionFailed"),
      });
    }
  };

  const onRunNow = () => {
    if (!api) return;
    void callMutation("run", () =>
      row.kind === "cron"
        ? api.runCronJob({ jobId: row.id })
        : row.conversationId
          ? api.runHeartbeat({ conversationId: row.conversationId })
          : Promise.resolve(),
    );
  };

  const onTogglePause = () => {
    if (!api) return;
    const next = !row.enabled;
    const busy: RowActionsState["busy"] = next ? "resume" : "pause";
    void callMutation(busy, () =>
      row.kind === "cron"
        ? api.updateCronJob({ jobId: row.id, patch: { enabled: next } })
        : row.conversationId
          ? api.upsertHeartbeat({
              conversationId: row.conversationId,
              enabled: next,
            })
          : Promise.resolve(),
    );
  };

  const onDelete = async () => {
    if (!api || row.kind !== "cron") return;
    await api.removeCronJob({ jobId: row.id });
    onMutation();
  };

  const badge = row.enabled
    ? nextRunText(row.nextRunAtMs, nowMs, { t, tPlural, locale })
    : t("global.schedule.paused");
  const webhook = row.on?.source === "webhook" ? row.on : null;

  return (
    <col {...s.scheduleDetailsDialogRow} {...(row.enabled ? null : s.scheduleDetailsDialogRowEnabledFalse)}>
      <col {...s.scheduleDetailsDialogRowMain}>
        <text {...s.scheduleDetailsDialogRowName}>{row.name}</text>
        <row {...s.scheduleDetailsDialogRowMeta}>
          {recurrence ? (
            <>
              <text {...s.scheduleDetailsDialogRowMetaText}>{recurrence}</text>
              {badge ? <text {...s.scheduleDetailsDialogRowMetaText} {...s.scheduleDetailsDialogRowMetaSep}>·</text> : null}
            </>
          ) : null}
          {badge ? <text {...s.scheduleDetailsDialogRowMetaText}>{badge}</text> : null}
          {row.model ? (
            <>
              {recurrence || badge ? <text {...s.scheduleDetailsDialogRowMetaText} {...s.scheduleDetailsDialogRowMetaSep}>·</text> : null}
              <text {...s.scheduleDetailsDialogRowMetaText}>{row.model}</text>
            </>
          ) : null}
        </row>
        {webhook?.url ? <WebhookUrl url={webhook.url} /> : null}
        {webhook?.verify ? <text {...s.scheduleDetailsDialogRowMetaText}>{webhookVerifyText(webhook.verify, t)}</text> : null}
      </col>
      <row {...s.scheduleDetailsDialogRowActions}>
        {row.on ? null : (
          <Button size="sm" disabled={state.busy !== "none" || !row.enabled} onPress={onRunNow}>{state.busy === "run"
              ? t("global.schedule.running")
              : t("global.schedule.runNow")}</Button>
        )}
        <Button size="sm" disabled={state.busy !== "none"} onPress={onTogglePause}>{state.busy === "pause"
            ? t("global.schedule.pausing")
            : state.busy === "resume"
              ? t("global.schedule.resuming")
              : row.enabled
                ? t("global.schedule.pause")
                : t("global.schedule.resume")}</Button>
        {row.kind === "cron" ? (
          <Button variant="danger" size="sm" disabled={state.busy !== "none"} onPress={() => setConfirmDelete(true)}>{t("global.schedule.delete")}</Button>
        ) : null}
      </row>
      <ConfirmDialog id={`schedule-details-delete-${row.id}`} open={confirmDelete} onOpenChange={setConfirmDelete} title={t("schedule.deleteTitle", { name: row.name })} body={t("schedule.deleteBody")} confirmLabel={t("schedule.delete")} onConfirm={onDelete} />
      {state.error && (
        <text w="full" {...s.scheduleDetailsDialogRowError} role="alert">
          {state.error}
        </text>
      )}
    </col>
  );
});

function WebhookUrl({ url }: { url: string }) {
  const s = useScheduleDetailsDialog();
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <row {...s.scheduleDetailsDialogRowUrl}>
      <text {...s.scheduleDetailsDialogRowMetaText} mono selectable nowrap truncate grow={1} minW={0} title={url}>
        {url}
      </text>
      <KitButton size="sm" icon={copied ? Icons.stella.Check : Icons.stella.Copy} onPress={() => void copyTextToClipboard(url).then(setCopied)}>
        {t("common.copy")}
      </KitButton>
    </row>
  );
}

export type ScheduleDetailsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  affected: ReadonlyArray<ScheduleToolAffectedRef>;
  summary?: string;
};

export function ScheduleDetailsDialog({
  open,
  onOpenChange,
  affected,
  summary,
}: ScheduleDetailsDialogProps) {
  const s = useScheduleDetailsDialog();
  const t = useT();
  const tPlural = useTPlural();
  const { rows, bumpRefresh } = useResolvedRows(affected, open);
  const nowMs = useNowTick(open && rows.length > 0, rows);

  const title = useMemo(() => {
    if (rows.length === 0) return t("global.schedule.dialogTitle");
    if (rows.length === 1) return rows[0].name;
    return tPlural("global.schedule.scheduleCount", rows.length);
  }, [rows, t, tPlural]);

  return (
    <Dialog id="schedule-details-dialog" open={open} onOpenChange={onOpenChange} fit>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogCloseButton />
        </DialogHeader>
        {summary ? <DialogDescription>{summary}</DialogDescription> : null}
        <DialogBody><col w="full" {...s.scheduleDetailsDialog_dialogBody}>
          {rows.length === 0 ? (
            <text w="full" {...s.scheduleDetailsDialogEmpty}>
              {t("global.schedule.missing")}
            </text>
          ) : (
            <col {...s.scheduleDetailsDialogRows}>
              {rows.map((row) => (
                <ScheduleDialogRow key={`${row.kind}:${row.id}`} row={row} nowMs={nowMs} onMutation={bumpRefresh} />
              ))}
            </col>
          )}
        </col></DialogBody>
    </Dialog>
  );
}
