// Meeting notes (the desktop's Meetings app): what main keeps for each recorded meeting and what the
// UI shows. A meeting is recorded on the computer (the microphone and what the computer plays),
// transcribed in pieces as it goes, and when it stops Stella writes notes from the person's own
// notes and the transcript.

export type MeetingStream = "mic" | "system";

export type MeetingState =
  /** Recording now. */
  | "recording"
  | "paused"
  /** Stopped; pieces of the recording are still being transcribed. */
  | "transcribing"
  /** Stella is writing the notes. */
  | "writing"
  | "ready"
  /** Writing the notes failed (`error` says why); the notes and transcript are kept. */
  | "failed";

export type MeetingRecord = {
  id: string;
  /** Stella's title once the notes are written; empty until then. */
  title: string;
  startedAtMs: number;
  endedAtMs: number | null;
  /** Time recorded, pauses left out, up to `resumedAtMs`. */
  recordedMs: number;
  /** When recording last started or resumed; null while paused or stopped. */
  resumedAtMs: number | null;
  sources: { mic: boolean; system: boolean };
  /** The person's own notes, as they typed them. */
  notes: string;
  /** Stella's notes (Markdown, without the title line). */
  enhanced: string | null;
  enhancedAtMs: number | null;
  state: MeetingState;
  /** Pieces of audio waiting to be transcribed. */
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
  /** The first words of Stella's notes or the person's own, for the list. */
  preview: string;
};

export type MeetingDetail = { record: MeetingRecord; transcript: MeetingLine[] };

export type MeetingsOverview = {
  /** This computer can record (a recorder for its system exists). */
  available: boolean;
  active: MeetingRecord | null;
};

/** A piece of a meeting's audio for the UI to transcribe (16 kHz mono WAV). */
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

/**
 * Drops lines the microphone caught from the computer's speakers: a microphone line whose words are
 * mostly in a line the computer played at the same time is that line heard twice.
 */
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

/** `[m:ss]` from the meeting's start. */
export const meetingClock = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
};
