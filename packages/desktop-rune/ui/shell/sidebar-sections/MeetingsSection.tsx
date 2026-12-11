import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { meetingClock, withoutEcho, type MeetingDetail, type MeetingLine, type MeetingRecord, type MeetingSummary } from "@stella/contracts/desktop/meetings";
import { useNavigate } from "../../app/route-store";
import {
  deleteMeeting,
  loadMeeting,
  openMeetingFolder,
  pauseMeeting,
  resumeMeeting,
  rewriteNotes,
  setMeetingNotes,
  startMeeting,
  stopMeeting,
  useMeetingLevels,
  useMeetings,
} from "@/features/meetings/meetings-store";
import { useViewState } from "@/platform/view-state/view-state";
import { useLocale, useT } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { dispatchComposeText } from "@/shared/lib/stella-orb-chat";
import { Button, ConfirmDialog, EmptyState, Icon, IconButton, Icons, Markdown, showContextMenu } from "../../kit";
import { fontSize, look, mixOklch, useTokens, radius } from "../../theme";
import { rune } from "../../chat/engine";
import { useTopInset } from "../top-inset";

type Translate = ReturnType<typeof useT>;

const COLUMN_W = 680;
const TITLE = look(fontSize.xl, 600, { lh: 1.25 });
const BODY = look(fontSize.md, 400, { lh: 1.5 });
const SMALL = look(fontSize.sm, 400);
const SMALL_STRONG = look(fontSize.sm, 500);
const XS = look(fontSize.xs, 400);
const NOTES_TEXT = { size: fontSize.lg, weight: 400, strongWeight: 600, lineHeight: 1.55 };

/**
 * Return starts a new line in a notes field. A plain multi-line field hands Return to `onSubmit` (the
 * composer sends with it), so the line break goes in where the caret is.
 */
function useLineBreaks(inputId: string, value: string, onChange: (next: string) => void) {
  const selection = useRef<{ start: number; end: number } | null>(null);
  return {
    onSelection: (range: { start: number; end: number }) => {
      selection.current = range;
    },
    onSubmit: () => {
      const { start, end } = selection.current ?? { start: value.length, end: value.length };
      const next = `${value.slice(0, start)}\n${value.slice(end)}`;
      const caret = start + 1;
      selection.current = { start: caret, end: caret };
      onChange(next);
      void rune().input.select(inputId, caret, caret);
    },
  };
}

const isOpenId = (value: unknown): boolean => value === null || typeof value === "string";

/** The Meetings app: record a meeting, jot notes while it runs, and read Stella's notes after. */
export const MeetingsSection = memo(function MeetingsSection() {
  const meetings = useMeetings();
  const [openId, setOpenId] = useViewState<string | null>("meetings.open", null, isOpenId);
  const inset = useTopInset();
  const open = openId ? meetings.list?.find((item) => item.id === openId) : undefined;
  let screen: ReactNode;
  if (meetings.active) screen = <RecordingScreen record={meetings.active} onStopped={(id) => setOpenId(id)} />;
  else if (openId && (open || meetings.details[openId])) screen = <MeetingScreen id={openId} onBack={() => setOpenId(null)} />;
  else screen = <ListScreen list={meetings.list} available={meetings.available} onOpen={setOpenId} />;
  return (
    <col id="meetings-section" grow={1} minH={0} w="full" align="center" pt={inset}>
      <col grow={1} minH={0} w="full" maxW={COLUMN_W}>
        {screen}
      </col>
    </col>
  );
});

function StartButton() {
  const t = useT();
  const { starting } = useMeetings();
  return (
    <Button id="meetings-start" variant="primary" icon={Icons.stella.Mic} busy={starting} onPress={() => void startMeeting()}>
      {starting ? t("meetings.starting") : t("meetings.start")}
    </Button>
  );
}

function StartError() {
  const t = useT();
  const tk = useTokens();
  const { startError } = useMeetings();
  if (!startError) return null;
  const key = {
    unavailable: "meetings.error.unavailable",
    "already-recording": "meetings.error.failed",
    "no-audio": "meetings.error.noAudio",
    "no-recorder": "meetings.error.noRecorder",
    "needs-permission": "meetings.error.needsPermission",
    failed: "meetings.error.failed",
  }[startError.reason];
  return (
    <text id="meetings-start-error" role="alert" {...SMALL} color={tk.c.textWeak} mt={10}>
      {t(key)}
    </text>
  );
}

const dayKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

function dayLabel(t: Translate, locale: string, ms: number): string {
  const now = new Date();
  const today = dayKey(now.getTime());
  const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime());
  const key = dayKey(ms);
  if (key === today) return t("meetings.today");
  if (key === yesterday) return t("meetings.yesterday");
  const sameYear = new Date(ms).getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(ms);
}

const timeOf = (locale: string, ms: number) => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(ms);

const minutesOf = (t: Translate, ms: number) => t("meetings.minutes", { count: String(Math.max(1, Math.round(ms / 60_000))) });

function ListScreen({ list, available, onOpen }: { list: MeetingSummary[] | null; available: boolean | null; onOpen: (id: string) => void }) {
  const t = useT();
  const tk = useTokens();
  const locale = useLocale();
  const groups = useMemo(() => {
    const out: { key: string; label: string; items: MeetingSummary[] }[] = [];
    for (const item of list ?? []) {
      const key = dayKey(item.startedAtMs);
      let group = out[out.length - 1];
      if (!group || group.key !== key) out.push((group = { key, label: dayLabel(t, locale, item.startedAtMs), items: [] }));
      group.items.push(item);
    }
    return out;
  }, [list, t, locale]);
  if (list === null) return null;
  if (list.length === 0) {
    return (
      <col grow={1} minH={0}>
        <EmptyState
          id="meetings-empty"
          motif="meetings"
          title={t("meetings.emptyTitle")}
          body={available === false ? t("meetings.error.unavailable") : t("meetings.emptyBody")}
          action={available === false ? undefined : { label: t("meetings.start"), icon: Icons.stella.Mic, onClick: () => void startMeeting() }}
        />
        <row justify="center" pb={24}>
          <StartError />
        </row>
      </col>
    );
  }
  return (
    <col grow={1} minH={0} scrollY id="meetings-list-scroll" px={14} pb={24}>
      <row align="center" justify="between" gap={12} pt={16} pb={6} px={10}>
        <text role="heading" {...TITLE} color={tk.c.textStrong}>
          {t("meetings.title")}
        </text>
        {available === false ? null : <StartButton />}
      </row>
      <row px={10}>
        <StartError />
      </row>
      <col id="meetings-list" role="list">
        {groups.map((group) => (
          <col key={group.key}>
            <text role="heading" {...look(fontSize.xs, 500, { em: 0.02 })} color={tk.c.textWeak} mt={18} mb={4} px={10}>
              {group.label}
            </text>
            {group.items.map((item) => (
              <MeetingRow key={item.id} item={item} onOpen={() => onOpen(item.id)} />
            ))}
          </col>
        ))}
      </col>
    </col>
  );
}

function stateLabel(t: Translate, state: MeetingSummary["state"]): string | null {
  if (state === "transcribing") return t("meetings.transcribing");
  if (state === "writing") return t("meetings.writing");
  if (state === "failed") return t("meetings.notWritten");
  return null;
}

function MeetingRow({ item, onOpen }: { item: MeetingSummary; onOpen: () => void }) {
  const t = useT();
  const tk = useTokens();
  const locale = useLocale();
  const title = item.title || t("meetings.untitled");
  const detail = stateLabel(t, item.state) ?? item.preview;
  return (
    <col
      id={`meetings-row-${item.id}`}
      role="listitem"
      label={title}
      focusable
      cursor="pointer"
      px={10}
      py={9}
      radius={radius.lg}
      hover={mixOklch(tk.c.foreground, 4, "transparent")}
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }}
      motion={{ dur: 0.12 }}
      onPress={onOpen}
    >
      <row align="center" gap={12}>
        <text {...look(fontSize.md, 500)} color={tk.c.textStrong} grow={1} minW={0} nowrap truncate>
          {title}
        </text>
        <text {...XS} color={tk.c.textWeak} nowrap shrink={false}>
          {`${timeOf(locale, item.startedAtMs)} · ${minutesOf(t, item.recordedMs)}`}
        </text>
      </row>
      {detail ? (
        <text {...SMALL} color={tk.c.textWeak} pt={2} maxLines={1} truncate>
          {detail}
        </text>
      ) : null}
    </col>
  );
}

function useNow(active: boolean, everyMs = 500) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

function LevelMeter() {
  const tk = useTokens();
  const levels = useMeetingLevels();
  const level = Math.max(levels?.mic ?? 0, levels?.system ?? 0);
  const bars = [0.55, 1, 0.75];
  return (
    <row id="meetings-level" align="center" gap={2} h={14} inert>
      {bars.map((scale, i) => (
        <box key={i} w={2} radius={radius.full} h={Math.max(3, Math.round(14 * Math.min(1, level * scale * 1.2)))} fill={tk.c.textWeak} motion={{ dur: 0.18, bounce: 0 }} />
      ))}
    </row>
  );
}

function sourcesLabel(t: Translate, record: MeetingRecord): string {
  if (record.sources.mic && record.sources.system) return t("meetings.sourcesBoth");
  return record.sources.mic ? t("meetings.sourcesMic") : t("meetings.sourcesSystem");
}

function RecordingScreen({ record, onStopped }: { record: MeetingRecord; onStopped: (id: string) => void }) {
  const t = useT();
  const tk = useTokens();
  const meetings = useMeetings();
  const paused = record.state === "paused";
  const now = useNow(!paused);
  const elapsed = record.recordedMs + (record.resumedAtMs ? Math.max(0, now - record.resumedAtMs) : 0);
  const [stopping, setStopping] = useState(false);
  const detail = meetings.details[record.id];
  const notesBreaks = useLineBreaks("meetings-notes", record.notes, (next) => setMeetingNotes(record.id, next));
  return (
    <col id="meetings-recording" grow={1} minH={0} px={24} pb={14}>
      <row align="center" gap={10} pt={14} pb={4} minH={44}>
        <box w={8} h={8} radius={radius.full} fill={paused ? tk.c.textWeak : tk.c.destructive} shrink={false} />
        <text id="meetings-clock" {...look(fontSize.md, 500)} color={tk.c.textStrong} nowrap shrink={false}>
          {paused ? `${meetingClock(elapsed)} · ${t("meetings.paused")}` : meetingClock(elapsed)}
        </text>
        {paused ? null : <LevelMeter />}
        <text {...XS} color={tk.c.textWeak} grow={1} minW={0} nowrap truncate>
          {sourcesLabel(t, record)}
        </text>
        <IconButton id="meetings-pause" icon={paused ? Icons.stella.Play : Icons.stella.Pause} label={paused ? t("meetings.resume") : t("meetings.pause")} size="md" onPress={paused ? resumeMeeting : pauseMeeting} />
        <Button
          id="meetings-stop"
          variant="secondary"
          size="lg"
          icon={Icons.stella.Square}
          disabled={stopping}
          onPress={() => {
            setStopping(true);
            void stopMeeting().then((id) => {
              setStopping(false);
              if (id) onStopped(id);
            });
          }}
        >
          {t("meetings.stop")}
        </Button>
      </row>
      <input
        id="meetings-notes"
        multiline
        grow={1}
        minH={120}
        w="full"
        pt={14}
        pb={14}
        autoFocus
        value={record.notes}
        placeholder={t("meetings.notesPlaceholder")}
        placeholderColor={tk.c.textWeak}
        label={t("meetings.notesLabel")}
        size={fontSize.lg}
        lineHeight={fontSize.lg * 1.6}
        family="sans"
        color={tk.c.textStrong}
        caretColor={tk.c.textStrong}
        spellcheck
        onInput={(next) => setMeetingNotes(record.id, next)}
        {...notesBreaks}
      />
      <Disclosure id="meetings-live-transcript" label={t("meetings.transcript")} detail={meetings.transcribeError ? t("meetings.transcribeWaiting") : undefined}>
        <col maxH={220} scrollY stickBottom id="meetings-live-transcript-scroll">
          <Transcript record={record} lines={detail?.transcript ?? []} empty={t("meetings.transcriptEmpty")} />
        </col>
      </Disclosure>
    </col>
  );
}

function Disclosure({ id, label, detail, defaultOpen = false, children }: { id: string; label: string; detail?: string; defaultOpen?: boolean; children: ReactNode }) {
  const tk = useTokens();
  const [open, setOpen] = useViewState<boolean>(`${id}.open`, defaultOpen);
  return (
    <col id={id} pt={6}>
      <row
        id={`${id}-toggle`}
        role="button"
        label={label}
        expanded={open}
        focusable
        cursor="pointer"
        align="center"
        gap={6}
        h={30}
        px={6}
        mx={-6}
        radius={radius.md}
        selfAlign="start"
        hoverGroup
        hover={mixOklch(tk.c.foreground, 4, "transparent")}
        focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }}
        onPress={() => setOpen(!open)}
      >
        <text {...SMALL_STRONG} color={tk.c.textBase} hoverColor={tk.c.textStrong} nowrap>
          {label}
        </text>
        <box rotate={open ? Math.PI / 2 : 0} motion={{ dur: 0.16, bounce: 0 }}>
          <Icon icon={Icons.stella.ChevronRight} size={13} color={tk.c.textMuted} />
        </box>
        {detail ? (
          <text {...XS} color={tk.c.textWeak} nowrap truncate>
            {detail}
          </text>
        ) : null}
      </row>
      {open ? (
        <col pt={6} enter={{ opacity: 0, y: -4, dur: 0.16, bounce: 0 }}>
          {children}
        </col>
      ) : null}
    </col>
  );
}

function Transcript({ record, lines, empty }: { record: MeetingRecord; lines: readonly MeetingLine[]; empty: string }) {
  const t = useT();
  const tk = useTokens();
  const shown = useMemo(() => withoutEcho(lines), [lines]);
  if (shown.length === 0) {
    return (
      <text {...SMALL} color={tk.c.textWeak} py={4}>
        {empty}
      </text>
    );
  }
  return (
    <col id={`meetings-transcript-${record.id}`} gap={12} pb={8} selectionGroup>
      {shown.map((line) => (
        <col key={`${line.stream}-${line.startMs}`} gap={2}>
          <row gap={8} align="center">
            <text {...look(fontSize.xs, 600)} color={line.stream === "mic" ? tk.c.textStrong : tk.c.textBase} nowrap>
              {line.stream === "mic" ? t("meetings.you") : t("meetings.others")}
            </text>
            <text {...XS} color={tk.c.textWeak} nowrap>
              {meetingClock(line.startMs - record.startedAtMs)}
            </text>
          </row>
          <text {...BODY} color={tk.c.textBase} selectable>
            {line.text}
          </text>
        </col>
      ))}
    </col>
  );
}

function MeetingScreen({ id, onBack }: { id: string; onBack: () => void }) {
  const t = useT();
  const tk = useTokens();
  const locale = useLocale();
  const navigate = useNavigate();
  const meetings = useMeetings();
  const detail: MeetingDetail | undefined = meetings.details[id];
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ownBreaks = useLineBreaks("meetings-own-notes-input", detail?.record.notes ?? "", (next) => setMeetingNotes(id, next));
  useEffect(() => {
    void loadMeeting(id);
  }, [id]);
  if (!detail) return null;
  const { record } = detail;
  const writingText = meetings.writing[id];
  const streaming = record.state === "writing";
  const notes = streaming ? (writingText ?? "").replace(/^#\s+.*\n?/u, "") : record.enhanced;
  const streamedTitle = streaming ? /^#\s+(.+)\n/u.exec(writingText ?? "")?.[1] : undefined;
  const title = record.title || streamedTitle || t("meetings.untitled");
  const when = `${dayLabel(t, locale, record.startedAtMs)} · ${timeOf(locale, record.startedAtMs)} · ${minutesOf(t, record.recordedMs)}`;
  const ask = () => {
    void navigate({ to: "/chat" }).then(() => {
      requestAnimationFrame(() => dispatchComposeText({ text: t("meetings.askPrompt", { title }) }));
    });
  };
  const more = () =>
    void showContextMenu(
      [
        { id: "rewrite", label: t("meetings.rewrite"), enabled: record.state === "ready" || record.state === "failed", run: () => rewriteNotes(id) },
        { id: "copy", label: t("meetings.copy"), enabled: Boolean(record.enhanced), run: () => void copyTextToClipboard(`# ${title}\n\n${record.enhanced ?? ""}`) },
        { id: "folder", label: t("meetings.showFolder"), run: () => openMeetingFolder(id) },
        { separator: true },
        { id: "delete", label: t("meetings.delete"), run: () => setConfirmDelete(true) },
      ],
      { anchor: "meetings-more" },
    );
  return (
    <col id="meetings-detail" grow={1} minH={0} scrollY px={24} pb={32}>
      <row align="center" justify="between" gap={8} pt={10} pb={8} mx={-8}>
        <row id="meetings-back" role="button" label={t("meetings.title")} focusable cursor="pointer" align="center" gap={2} h={28} px={6} radius={radius.md} hoverGroup hover={mixOklch(tk.c.foreground, 4, "transparent")} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }} onPress={onBack}>
          <Icon icon={Icons.stella.ChevronLeft} size={14} color={tk.c.textMuted} hoverColor={tk.c.textStrong} />
          <text {...SMALL} color={tk.c.textWeak} hoverColor={tk.c.textStrong} nowrap>
            {t("meetings.title")}
          </text>
        </row>
        <row align="center" gap={4}>
          <Button id="meetings-ask" variant="ghost" size="lg" icon={Icons.stella.MessageSquare} onPress={ask}>
            {t("meetings.askStella")}
          </Button>
          <IconButton id="meetings-more" icon={Icons.stella.MoreHorizontal} label={t("meetings.more")} size="lg" onPress={more} />
        </row>
      </row>
      <ConfirmDialog
        id="meetings-confirm-delete"
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t("meetings.deleteConfirm")}
        confirmLabel={t("meetings.deleteAction")}
        onConfirm={() => deleteMeeting(id).then(onBack)}
      />
      <text id="meetings-title" role="heading" {...look(fontSize["2xl"], 600, { lh: 1.25 })} color={tk.c.textStrong} pt={8} selectable>
        {title}
      </text>
      <text {...SMALL} color={tk.c.textWeak} pt={4}>
        {`${when} · ${sourcesLabel(t, record)}`}
      </text>
      <Status record={record} transcribeError={meetings.transcribeError} />
      <col pt={14}>
        {notes ? <Markdown id={`meetings-notes-${id}`} text={notes} streaming={streaming} chat={NOTES_TEXT} /> : null}
        {!notes && record.state === "ready" ? (
          <text {...BODY} color={tk.c.textWeak}>
            {t("meetings.nothingHeard")}
          </text>
        ) : null}
      </col>
      <col pt={18}>
        <Disclosure id="meetings-own-notes" label={t("meetings.yourNotes")}>
          <input
            id="meetings-own-notes-input"
            multiline
            minLines={2}
            w="full"
            py={4}
            value={record.notes}
            placeholder={t("meetings.ownNotesPlaceholder")}
            placeholderColor={tk.c.textWeak}
            label={t("meetings.yourNotes")}
            size={fontSize.md}
            lineHeight={fontSize.md * 1.55}
            family="sans"
            color={tk.c.textStrong}
            caretColor={tk.c.textStrong}
            onInput={(next) => setMeetingNotes(id, next)}
            {...ownBreaks}
          />
        </Disclosure>
        <Disclosure id="meetings-transcript" label={t("meetings.transcript")}>
          <Transcript record={record} lines={detail.transcript} empty={t("meetings.transcriptNone")} />
        </Disclosure>
      </col>
    </col>
  );
}

function Status({ record, transcribeError }: { record: MeetingRecord; transcribeError: string | null }) {
  const t = useT();
  const tk = useTokens();
  if (record.state === "failed") {
    return (
      <row id="meetings-status" role="alert" align="center" gap={10} pt={14} wrap>
        <text {...SMALL} color={tk.c.textBase} grow={1} minW={0}>
          {record.error ? t("meetings.failedWithReason", { reason: record.error }) : t("meetings.notWritten")}
        </text>
        <Button id="meetings-retry" variant="secondary" size="lg" onPress={() => rewriteNotes(record.id)}>
          {t("meetings.tryAgain")}
        </Button>
      </row>
    );
  }
  if (record.state !== "transcribing" && record.state !== "writing") return null;
  const label = record.state === "writing" ? t("meetings.writing") : transcribeError ? t("meetings.transcribeWaiting") : t("meetings.transcribing");
  return (
    <row id="meetings-status" role="status" align="center" gap={8} pt={14}>
      <Icon icon={Icons.stella.LoaderCircle} size={13} color={tk.c.textMuted} spin={1.1} />
      <text {...SMALL} color={tk.c.textWeak}>
        {label}
      </text>
    </row>
  );
}
