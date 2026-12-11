export type MeetingStream = "mic" | "system";

export type MeetingState =
  | "recording"
  | "paused"
  | "transcribing"
  | "writing"
  | "ready"
  | "failed";

export type MeetingRecord = {
  id: string;
  title: string;
  startedAtMs: number;
  endedAtMs: number | null;
  recordedMs: number;
  resumedAtMs: number | null;
  sources: { mic: boolean; system: boolean };
  lost?: MeetingStream[];
  notes: string;
  enhanced: string | null;
  enhancedAtMs: number | null;
  state: MeetingState;
  pending: number;
  error?: string;
};

export type MeetingLine = {
  stream: MeetingStream;
  startMs: number;
  endMs: number;
  text: string;
};

export type MeetingSummary = Pick<MeetingRecord, "id" | "title" | "startedAtMs" | "recordedMs" | "state"> & {
  preview: string;
};

export type MeetingDetail = { record: MeetingRecord; transcript: MeetingLine[] };

export type MeetingsOverview = {
  available: boolean;
  active: MeetingRecord | null;
};

export type MeetingPiece = {
  meetingId: string;
  pieceId: string;
  stream: MeetingStream;
  startMs: number;
  endMs: number;
  wav: ArrayBuffer;
};

export type MeetingStartResult =
  | { ok: true; meeting: MeetingRecord }
  | { ok: false; reason: "unavailable" | "already-recording" | "no-audio" | "no-recorder" | "needs-permission" | "failed"; message?: string };

export type MeetingsChanged =
  | { kind: "record"; record: MeetingRecord }
  | { kind: "line"; meetingId: string; line: MeetingLine }
  | { kind: "writing"; meetingId: string; text: string }
  | { kind: "deleted"; meetingId: string }
  | { kind: "pieces" };

export type MeetingLevels = { meetingId: string; mic: number; system: number };

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

export const withoutEcho = (lines: readonly MeetingLine[]): MeetingLine[] => {
  const played = lines.filter((line) => line.stream === "system");
  if (played.length === 0) return [...lines];
  return lines.filter((line) => {
    if (line.stream !== "mic") return true;
    const said = words(line.text);
    if (said.length === 0) return false;
    const heard = new Set<string>();
    for (const other of played) {
      if (other.endMs < line.startMs - 2_000 || other.startMs > line.endMs + 2_000) continue;
      for (const word of words(other.text)) heard.add(word);
    }
    if (heard.size === 0) return true;
    const shared = said.filter((word) => heard.has(word)).length;
    return shared / said.length < 0.6;
  });
};

export const meetingClock = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
};
