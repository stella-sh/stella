// The Meetings app's state in the window: the meeting being recorded, the saved meetings, the one open,
// and the live levels. Main keeps the meetings (main/services/meetings); this mirrors them and keeps
// up with its `meetings.onChanged` events. Lives in its own module so a swap of the section's
// components keeps it.

import { useSyncExternalStore } from "react";
import type { MeetingDetail, MeetingLevels, MeetingLine, MeetingRecord, MeetingsChanged, MeetingStartResult, MeetingSummary } from "@stella/contracts/desktop/meetings";

export const meetingsApi = () => window.desktop?.meetings;

export type MeetingsSnapshot = {
  /** Whether this computer can record; null until asked. */
  available: boolean | null;
  active: MeetingRecord | null;
  list: MeetingSummary[] | null;
  details: Record<string, MeetingDetail>;
  /** Stella's notes while they are being written, by meeting. */
  writing: Record<string, string>;
  levels: MeetingLevels | null;
  /** The last thing that went wrong transcribing, shown until a piece goes through. */
  transcribeError: string | null;
  starting: boolean;
  startError: Extract<MeetingStartResult, { ok: false }> | null;
};

let snapshot: MeetingsSnapshot = {
  available: null,
  active: null,
  list: null,
  details: {},
  writing: {},
  levels: null,
  transcribeError: null,
  starting: false,
  startError: null,
};

const listeners = new Set<() => void>();
const levelListeners = new Set<() => void>();

const set = (patch: Partial<MeetingsSnapshot>) => {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
};

const summaryOf = (record: MeetingRecord, previous?: MeetingSummary): MeetingSummary => ({
  id: record.id,
  title: record.title,
  startedAtMs: record.startedAtMs,
  recordedMs: record.recordedMs,
  state: record.state,
  preview: previous?.preview ?? "",
});

const withRecord = (record: MeetingRecord) => {
  const list = snapshot.list ? [...snapshot.list] : null;
  if (list) {
    const at = list.findIndex((item) => item.id === record.id);
    const preview = (record.enhanced ?? record.notes).replace(/[#*_`>[\]-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
    const summary = { ...summaryOf(record, list[at]), preview };
    if (at >= 0) list[at] = summary;
    else list.unshift(summary);
  }
  const detail = snapshot.details[record.id];
  const details = detail ? { ...snapshot.details, [record.id]: { ...detail, record: mergeNotes(record, detail.record) } } : snapshot.details;
  const recording = record.state === "recording" || record.state === "paused";
  const active = recording ? mergeNotes(record, snapshot.active) : snapshot.active?.id === record.id ? null : snapshot.active;
  const writing = record.state === "writing" ? snapshot.writing : without(snapshot.writing, record.id);
  set({ list, details, active, writing });
};

/** The notes the window is typing win over an older copy coming back from main. */
const mergeNotes = (incoming: MeetingRecord, local: MeetingRecord | null | undefined): MeetingRecord =>
  local && local.id === incoming.id && pendingNotes.has(incoming.id) ? { ...incoming, notes: local.notes } : incoming;

const without = <T,>(map: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
};

const addLine = (meetingId: string, line: MeetingLine) => {
  const detail = snapshot.details[meetingId];
  const details = detail ? { ...snapshot.details, [meetingId]: { ...detail, transcript: [...detail.transcript, line].sort((a, b) => a.startMs - b.startMs) } } : snapshot.details;
  set({ details, transcribeError: null });
};

const onChanged = (event: MeetingsChanged) => {
  switch (event.kind) {
    case "record":
      withRecord(event.record);
      break;
    case "line":
      addLine(event.meetingId, event.line);
      break;
    case "writing":
      set({ writing: { ...snapshot.writing, [event.meetingId]: event.text } });
      break;
    case "deleted":
      set({
        list: snapshot.list?.filter((item) => item.id !== event.meetingId) ?? null,
        details: without(snapshot.details, event.meetingId),
      });
      break;
    case "pieces":
      break;
  }
};

let started = false;

/** Subscribes to main once, and loads what is recording and the list. */
export const ensureMeetings = () => {
  if (started) return;
  const api = meetingsApi();
  if (!api) return;
  started = true;
  api.onChanged(onChanged);
  api.onLevels((levels) => {
    snapshot = { ...snapshot, levels };
    for (const listener of levelListeners) listener();
  });
  void refresh();
};

export const refresh = async () => {
  const api = meetingsApi();
  if (!api) return;
  const [overview, list] = await Promise.all([api.overview(), api.list()]);
  set({ available: overview.available, active: overview.active, list });
};

export const loadMeeting = async (id: string) => {
  const detail = await meetingsApi()?.get({ id });
  if (detail) set({ details: { ...snapshot.details, [id]: detail } });
};

export const useMeetings = (): MeetingsSnapshot => {
  ensureMeetings();
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
  );
};

/** The live levels (five times a second while recording), apart from the rest so they redraw only the meter. */
export const useMeetingLevels = (): MeetingLevels | null =>
  useSyncExternalStore(
    (listener) => {
      levelListeners.add(listener);
      return () => levelListeners.delete(listener);
    },
    () => snapshot.levels,
  );

export const startMeeting = async (): Promise<MeetingRecord | null> => {
  const api = meetingsApi();
  if (!api || snapshot.starting) return null;
  set({ starting: true, startError: null });
  try {
    const result = await api.start();
    if (!result.ok) {
      set({ startError: result });
      return null;
    }
    set({ active: result.meeting, details: { ...snapshot.details, [result.meeting.id]: { record: result.meeting, transcript: [] } } });
    withRecord(result.meeting);
    return result.meeting;
  } catch (error) {
    set({ startError: { ok: false, reason: "failed", message: (error as Error).message } });
    return null;
  } finally {
    set({ starting: false });
  }
};

export const stopMeeting = async (): Promise<string | null> => {
  const id = snapshot.active?.id ?? null;
  if (id) await flushNotes(id);
  const record = await meetingsApi()?.stop();
  if (record) withRecord(record);
  return id;
};

export const pauseMeeting = () => void meetingsApi()?.pause();
export const resumeMeeting = () => void meetingsApi()?.resume();

const pendingNotes = new Map<string, { notes: string; timer: ReturnType<typeof setTimeout> }>();
const NOTES_SAVE_MS = 400;

/** The person's notes, kept in the window at once and saved shortly after they stop typing. */
export const setMeetingNotes = (id: string, notes: string) => {
  const active = snapshot.active?.id === id ? { ...snapshot.active, notes } : snapshot.active;
  const detail = snapshot.details[id];
  set({ active, details: detail ? { ...snapshot.details, [id]: { ...detail, record: { ...detail.record, notes } } } : snapshot.details });
  const previous = pendingNotes.get(id);
  if (previous) clearTimeout(previous.timer);
  pendingNotes.set(id, { notes, timer: setTimeout(() => void flushNotes(id), NOTES_SAVE_MS) });
};

export const flushNotes = async (id: string) => {
  const pending = pendingNotes.get(id);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingNotes.delete(id);
  await meetingsApi()?.setNotes({ id, notes: pending.notes });
};

/** Stella writes the notes again, from the notes as they are now typed. */
export const rewriteNotes = (id: string) =>
  void flushNotes(id)
    .catch(() => undefined)
    .then(() => meetingsApi()?.enhance({ id }));

export const deleteMeeting = async (id: string) => {
  await meetingsApi()?.remove({ id });
};

export const openMeetingFolder = (id?: string) => void meetingsApi()?.openFolder(id ? { id } : {});

export const reportTranscribeError = (message: string | null) => {
  if (snapshot.transcribeError !== message) set({ transcribeError: message });
};
