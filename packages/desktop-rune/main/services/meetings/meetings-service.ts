import { randomBytes } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import {
  meetingClock,
  withoutEcho,
  type MeetingDetail,
  type MeetingLevels,
  type MeetingLine,
  type MeetingPiece,
  type MeetingRecord,
  type MeetingsChanged,
  type MeetingsOverview,
  type MeetingStartResult,
  type MeetingStream,
  type MeetingSummary,
} from "@stella/contracts/desktop/meetings";
import { MeetingCaptureController } from "../meeting-capture-controller.js";
import { encodeWav, RATE } from "./meeting-audio.js";
import { StreamChunker, type Piece } from "./meeting-chunker.js";
import { HelperMeetingRecorder, LinuxMeetingRecorder, meetingRecorderAvailable, readHelperSession, type MeetingRecorder, type RecorderSink, type RecorderStart } from "./meeting-recorders.js";
import { t } from "../i18n-service.js";

export type MeetingCompletion = (request: { systemPrompt: string; userText: string; onDelta: (text: string) => void }) => Promise<string>;

export type MeetingsServiceOptions = {
  getStellaDataDir: () => string | null;
  broadcast: (event: MeetingsChanged) => void;
  broadcastLevels: (levels: MeetingLevels) => void;
  complete: MeetingCompletion;
  getCaptureController: () => MeetingCaptureController | null;
  setCaptureController: (controller: MeetingCaptureController | null) => void;
};

const LEASE_MS = 3 * 60_000;
const MAX_PIECE_ATTEMPTS = 4;
const LEVEL_EVERY_MS = 200;
const GIVE_UP_AFTER_MS = 10 * 60_000;
const MAX_TRANSCRIPT_CHARS = 400_000;
const WRITING_EVENT_MS = 120;

type Active = {
  record: MeetingRecord;
  dir: string;
  recorder: MeetingRecorder;
  chunkers: Record<MeetingStream, StreamChunker>;
  runningSince: number | null;
  levels: ReturnType<typeof setInterval>;
  seq: number;
};

const SAFE_ID = /^mtg-[a-z0-9-]{4,64}$/;

const newId = (now: number): string => `mtg-${now.toString(36)}-${randomBytes(3).toString("hex")}`;

const levelOf = (rmsValue: number): number => {
  if (rmsValue <= 0) return 0;
  const db = 20 * Math.log10(rmsValue / 32768);
  return Math.max(0, Math.min(1, (db + 60) / 45));
};

export const ENHANCE_SYSTEM_PROMPT = [
  "You write meeting notes. You get the rough notes a person typed during a meeting and the meeting's transcript, and you return clear, well-organised notes in Markdown.",
  "",
  "- The first line is `# ` and a short, specific title for the meeting (at most eight words).",
  "- The person's own notes lead. Every point they wrote appears as a bold line in their wording (tidied only for spelling and capitals), with what the transcript adds about it as bullets beneath it. Never contradict them.",
  "- Then group the rest of what matters into short sections with `##` headings and tight bullets. Add `## Decisions` and `## Action items` (as `- [ ] who: what, by when`) when the meeting had any; leave out a section with nothing in it.",
  "- In the transcript, `You` is the person taking notes and `Others` is everyone heard through their computer. Use people's names when the transcript gives them.",
  "- Only what the notes or transcript say: no filler, no preamble, no closing remarks. Transcription can mishear words: write what was clearly meant.",
  "- Write in the language the meeting was held in.",
].join("\n");

export const enhancePrompt = (record: MeetingRecord, transcript: readonly MeetingLine[]): string => {
  const lines = withoutEcho(transcript)
    .map((line) => `[${meetingClock(line.startMs - record.startedAtMs)}] ${line.stream === "mic" ? "You" : "Others"}: ${line.text}`)
    .join("\n");
  const clipped = lines.length > MAX_TRANSCRIPT_CHARS ? `${lines.slice(0, MAX_TRANSCRIPT_CHARS)}\n[…the rest of the transcript is left out]` : lines;
  const when = new Date(record.startedAtMs).toString();
  return [
    `Meeting started ${when}, ${Math.round(record.recordedMs / 60_000)} min recorded.`,
    "",
    "<my_notes>",
    record.notes.trim() || "(none)",
    "</my_notes>",
    "",
    "<transcript>",
    clipped || "(nothing was heard)",
    "</transcript>",
  ].join("\n");
};

export const splitTitle = (markdown: string): { title: string; body: string } => {
  const text = markdown.trim().replace(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/u, "$1").trim();
  const match = /^#\s+(.+)\n?/u.exec(text);
  if (!match) return { title: "", body: text };
  return { title: match[1]!.replace(/[#*_`]/g, "").trim().slice(0, 120), body: text.slice(match[0].length).trim() };
};

export const meetingMarkdown = (record: MeetingRecord, transcript: readonly MeetingLine[]): string => {
  const start = new Date(record.startedAtMs);
  const title = record.title || t("meetings.markdown.fallbackTitle", { date: start.toLocaleString() });
  const out = [
    `# ${title}`,
    "",
    t("meetings.markdown.header", { date: start.toLocaleString(), minutes: Math.max(1, Math.round(record.recordedMs / 60_000)) }),
    "",
  ];
  if (record.enhanced) out.push(`## ${t("meetings.markdown.notes")}`, "", record.enhanced, "");
  if (record.notes.trim()) out.push(`## ${t("meetings.markdown.ownNotes")}`, "", record.notes.trim(), "");
  const lines = withoutEcho(transcript);
  if (lines.length > 0) {
    out.push(`## ${t("meetings.markdown.transcript")}`, "");
    for (const line of lines) out.push(`[${meetingClock(line.startMs - record.startedAtMs)}] ${line.stream === "mic" ? t("meetings.markdown.me") : t("meetings.markdown.others")}: ${line.text}`);
    out.push("");
  }
  return out.join("\n");
};

const previewOf = (record: MeetingRecord): string =>
  (record.enhanced ?? record.notes)
    .replace(/^#+\s.*$/gmu, "")
    .replace(/[*_`>#[\]]/g, "")
    .replace(/^\s*-\s*/gmu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);

export class MeetingsService {
  private records = new Map<string, MeetingRecord>();
  private loaded: Promise<void> | null = null;
  private active: Active | null = null;
  private transition: Promise<unknown> = Promise.resolve();
  private transitions = 0;
  private writes = new Map<string, Promise<void>>();
  private leases = new Map<string, number>();
  private attempts = new Map<string, number>();
  private writing = new Set<string>();
  private finishing = new Set<string>();
  private pieceWrites = new Set<Promise<void>>();
  private quitting = false;
  private stopping: Active | null = null;
  private firstFailed = new Map<string, number>();

  constructor(private readonly options: MeetingsServiceOptions) {}

  private root(): string | null {
    const data = this.options.getStellaDataDir();
    return data ? path.join(data, "meetings") : null;
  }

  private dirOf(id: string): string | null {
    const root = this.root();
    return root && SAFE_ID.test(id) ? path.join(root, id) : null;
  }

  private load(): Promise<void> {
    this.loaded ??= this.readAll().catch((error) => {
      console.warn("[meetings] reading meetings failed:", (error as Error).message);
    });
    return this.loaded;
  }

  private async readAll(): Promise<void> {
    const root = this.root();
    if (!root || !existsSync(root)) return;
    const resume: string[] = [];
    await this.settleCapture(null);
    for (const name of await fs.readdir(root)) {
      if (!SAFE_ID.test(name)) continue;
      const record = await fs
        .readFile(path.join(root, name, "meeting.json"), "utf8")
        .then((raw) => JSON.parse(raw) as MeetingRecord)
        .catch(() => null);
      if (!record || record.id !== name) {
        const recovered = record ? null : await this.recoverUnsaved(name);
        if (recovered) resume.push(name);
        continue;
      }
      this.records.set(name, record);
      if (record.state === "recording" || record.state === "paused") {
        const lastWrite = await this.lastWrite(name);
        const endedAt = Math.max(record.resumedAtMs ?? record.startedAtMs, lastWrite ?? record.resumedAtMs ?? record.startedAtMs);
        if (record.resumedAtMs) record.recordedMs += Math.max(0, endedAt - record.resumedAtMs);
        record.endedAtMs ??= endedAt;
        record.resumedAtMs = null;
        record.state = "transcribing";
      }
      if (record.state === "writing") record.state = "transcribing";
      await this.recoverSegments(name);
      record.pending = (await this.pieceFiles(name)).length;
      if (record.state === "transcribing") resume.push(name);
    }
    for (const id of resume) void this.save(id).then(() => this.maybeWrite(id));
  }

  private async lastWrite(id: string): Promise<number | null> {
    const dir = this.dirOf(id);
    if (!dir) return null;
    const files = [path.join(dir, "transcript.jsonl"), path.join(dir, "meeting.json"), ...(await this.pieceFiles(id)).map((name) => path.join(dir, "pieces", name))];
    let latest: number | null = null;
    for (const file of files) {
      const stat = await fs.stat(file).catch(() => null);
      if (stat && (latest === null || stat.mtimeMs > latest)) latest = stat.mtimeMs;
    }
    return latest;
  }

  private captureController(): MeetingCaptureController | null {
    if (process.platform === "linux") return null;
    const existing = this.options.getCaptureController();
    if (existing) return existing;
    const data = this.options.getStellaDataDir();
    if (!data) return null;
    const controller = new MeetingCaptureController(data);
    this.options.setCaptureController(controller);
    return controller;
  }

  private async settleCapture(liveId: string | null): Promise<string | null> {
    const controller = this.captureController();
    if (!controller) return null;
    const live = await controller.probe().catch(() => null);
    if (!live) return null;
    const stopped = live.recording ? await controller.stop().catch(() => null) : null;
    await controller.shutdown().catch(() => undefined);
    const orphan = stopped?.sessionId ?? live.sessionId;
    if (!orphan || orphan === liveId || !SAFE_ID.test(orphan)) return null;
    console.warn(`[meetings] stopped a recording no meeting owned (${orphan})`);
    return orphan;
  }

  private async recoverSegments(id: string): Promise<{ mic: boolean; system: boolean; firstMs: number | null; lastMs: number | null }> {
    const dir = this.dirOf(id);
    const heard = { mic: false, system: false, firstMs: null as number | null, lastMs: null as number | null };
    if (!dir) return heard;
    let seq = Math.max(0, ...(await this.pieceFiles(id)).map((name) => Number.parseInt(name, 10) || 0));
    const pieces: Piece[] = [];
    const chunkers = { mic: new StreamChunker("mic", (piece) => pieces.push(piece)), system: new StreamChunker("system", (piece) => pieces.push(piece)) };
    await readHelperSession(dir, 0, {
      audio: (stream, pcm, atMs) => {
        heard[stream] = true;
        heard.firstMs = Math.min(heard.firstMs ?? atMs, atMs);
        heard.lastMs = Math.max(heard.lastMs ?? 0, atMs + (pcm.length * 1000) / RATE);
        chunkers[stream].push(pcm, atMs);
      },
      lost: () => undefined,
    });
    chunkers.mic.flush();
    chunkers.system.flush();
    for (const piece of pieces) await this.keepPiece(id, piece, ++seq);
    return heard;
  }

  private async recoverUnsaved(id: string): Promise<boolean> {
    const dir = this.dirOf(id);
    if (!dir) return false;
    const now = Date.now();
    const record: MeetingRecord = {
      id,
      title: "",
      startedAtMs: now,
      endedAtMs: now,
      recordedMs: 0,
      resumedAtMs: null,
      sources: { mic: false, system: false },
      notes: "",
      enhanced: null,
      enhancedAtMs: null,
      state: "transcribing",
      pending: 0,
    };
    this.records.set(id, record);
    const heard = await this.recoverSegments(id);
    record.pending = (await this.pieceFiles(id)).length;
    if (record.pending === 0 || heard.firstMs === null) {
      this.records.delete(id);
      const left = await fs.readdir(dir, { recursive: true }).catch(() => [] as string[]);
      if (!left.some((name) => String(name).endsWith(".wav"))) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return false;
    }
    record.startedAtMs = Math.round(heard.firstMs);
    record.endedAtMs = Math.round(Math.max(heard.lastMs ?? heard.firstMs, heard.firstMs));
    record.recordedMs = record.endedAtMs - record.startedAtMs;
    record.sources = { mic: heard.mic, system: heard.system };
    console.warn(`[meetings] recovered a recording that was never saved (${id})`);
    return true;
  }

  private async adopt(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) {
      if (await this.recoverUnsaved(id)) await this.save(id).then(() => this.maybeWrite(id));
      return;
    }
    await this.recoverSegments(id);
    record.pending = (await this.pieceFiles(id)).length;
    if (record.state === "recording" || record.state === "paused") {
      record.endedAtMs ??= Date.now();
      record.resumedAtMs = null;
      record.state = "transcribing";
    }
    await this.save(id);
    this.changed(id);
    void this.maybeWrite(id);
  }

  private async pieceFiles(id: string): Promise<string[]> {
    const dir = this.dirOf(id);
    if (!dir) return [];
    const names = await fs.readdir(path.join(dir, "pieces")).catch(() => [] as string[]);
    return names.filter((name) => name.endsWith(".wav")).sort();
  }

  private save(id: string): Promise<void> {
    const previous = this.writes.get(id) ?? Promise.resolve();
    const next = previous.then(async () => {
      const record = this.records.get(id);
      const dir = this.dirOf(id);
      if (!record || !dir || !existsSync(dir)) return;
      const json = path.join(dir, "meeting.json");
      await fs.writeFile(`${json}.tmp`, JSON.stringify(record, null, 2));
      await fs.rename(`${json}.tmp`, json);
      const markdown = meetingMarkdown(record, await this.transcript(id));
      const notes = path.join(dir, "notes.md");
      await fs.writeFile(`${notes}.tmp`, markdown);
      await fs.rename(`${notes}.tmp`, notes);
    });
    const settled = next.catch((error) => {
      console.warn("[meetings] saving a meeting failed:", (error as Error).message);
    });
    this.writes.set(id, settled);
    return settled;
  }

  private changed(id: string): void {
    const record = this.records.get(id);
    if (record) this.options.broadcast({ kind: "record", record: { ...record } });
  }

  private async transcript(id: string): Promise<MeetingLine[]> {
    const dir = this.dirOf(id);
    if (!dir) return [];
    const raw = await fs.readFile(path.join(dir, "transcript.jsonl"), "utf8").catch(() => "");
    const lines: MeetingLine[] = [];
    const seen = new Set<string>();
    for (const row of raw.split("\n")) {
      if (!row.trim()) continue;
      try {
        const line = JSON.parse(row) as MeetingLine;
        const key = `${line.stream}-${line.startMs}-${line.endMs}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lines.push(line);
      } catch {}
    }
    return lines.sort((a, b) => a.startMs - b.startMs);
  }

  async overview(): Promise<MeetingsOverview> {
    await this.load();
    return { available: Boolean(this.root()) && meetingRecorderAvailable(), active: this.active ? { ...this.active.record } : null };
  }

  async list(): Promise<MeetingSummary[]> {
    await this.load();
    return [...this.records.values()]
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .map((record) => ({ id: record.id, title: record.title, startedAtMs: record.startedAtMs, recordedMs: record.recordedMs, state: record.state, preview: previewOf(record) }));
  }

  async get(id: string): Promise<MeetingDetail | null> {
    await this.load();
    const record = this.records.get(id);
    if (!record) return null;
    return { record: { ...record }, transcript: await this.transcript(id) };
  }

  isRecording(): boolean {
    return this.active !== null || this.transitions > 0;
  }

  private fenced<T>(run: () => Promise<T>): Promise<T> {
    this.transitions += 1;
    const next = this.transition.then(run);
    this.transition = next.catch(() => undefined);
    return next.finally(() => {
      this.transitions -= 1;
    });
  }

  start(): Promise<MeetingStartResult> {
    return this.fenced(() => this.startMeeting());
  }

  private async startMeeting(): Promise<MeetingStartResult> {
    await this.load();
    const root = this.root();
    if (!root || !meetingRecorderAvailable()) return { ok: false, reason: "unavailable" };
    if (this.quitting) return { ok: false, reason: "unavailable" };
    if (this.active) return { ok: false, reason: "already-recording" };
    const now = Date.now();
    const id = newId(now);
    const dir = path.join(root, id);
    await fs.mkdir(path.join(dir, "pieces"), { recursive: true });
    const record: MeetingRecord = {
      id,
      title: "",
      startedAtMs: now,
      endedAtMs: null,
      recordedMs: 0,
      resumedAtMs: null,
      sources: { mic: false, system: false },
      notes: "",
      enhanced: null,
      enhancedAtMs: null,
      state: "recording",
      pending: 0,
    };
    const sink: RecorderSink = {
      audio: (stream, pcm, atMs) => {
        const owner = this.active?.record.id === id ? this.active : this.stopping?.record.id === id ? this.stopping : null;
        owner?.chunkers[stream].push(pcm, atMs);
      },
      lost: (stream, message) => {
        console.warn(`[meetings] the ${stream} stream ended:`, message);
        const active = this.active;
        if (active?.record.id !== id) return;
        active.chunkers[stream].flush();
        active.record.sources = { ...active.record.sources, [stream]: false };
        active.record.lost = [...new Set([...(active.record.lost ?? []), stream])];
        if (!active.record.sources.mic && !active.record.sources.system) void this.fenced(() => this.stopMeeting(id));
        else {
          void this.save(id);
          this.changed(id);
        }
      },
    };
    const recorder =
      process.platform === "linux"
        ? new LinuxMeetingRecorder(sink)
        : new HelperMeetingRecorder(this.options.getStellaDataDir()!, sink, this.options.getCaptureController());
    if (recorder instanceof HelperMeetingRecorder) this.options.setCaptureController(recorder.captureController);
    const onPiece = (piece: Piece) => {
      const write = this.addPiece(id, piece).catch((error: Error) => console.warn("[meetings] keeping a piece failed:", error.message));
      this.pieceWrites.add(write);
      void write.finally(() => this.pieceWrites.delete(write));
    };
    const active: Active = {
      record,
      dir,
      recorder,
      chunkers: { mic: new StreamChunker("mic", onPiece), system: new StreamChunker("system", onPiece) },
      runningSince: now,
      levels: setInterval(() => {
        if (this.active !== active) return;
        const running = active.runningSince !== null;
        this.options.broadcastLevels({
          meetingId: id,
          mic: running && record.sources.mic ? levelOf(active.chunkers.mic.level) : 0,
          system: running && record.sources.system ? levelOf(active.chunkers.system.level) : 0,
        });
      }, LEVEL_EVERY_MS),
      seq: 0,
    };
    this.active = active;
    this.records.set(id, record);
    const begin = () => recorder.start(id, dir).catch((error: Error): RecorderStart => ({ mic: false, system: false, reason: error.message }));
    let started = await begin();
    if (started.reason === "already-recording") {
      const orphan = await this.settleCapture(id);
      if (orphan) await this.adopt(orphan);
      started = await begin();
    }
    if (!started.mic && !started.system) {
      clearInterval(active.levels);
      this.active = null;
      this.records.delete(id);
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      const reason = started.reason === "needs-screen-permission" ? "needs-permission" : started.reason === "no-recorder" ? "no-recorder" : started.reason === "no-audio" ? "no-audio" : "failed";
      return { ok: false, reason, message: started.reason };
    }
    record.sources = { mic: started.mic, system: started.system };
    record.startedAtMs = Date.now();
    record.resumedAtMs = record.startedAtMs;
    active.runningSince = record.startedAtMs;
    await this.save(id);
    this.changed(id);
    return { ok: true, meeting: { ...record } };
  }

  private async addPiece(id: string, piece: Piece): Promise<void> {
    const owner = this.active?.record.id === id ? this.active : this.stopping?.record.id === id ? this.stopping : null;
    await this.keepPiece(id, piece, owner ? ++owner.seq : Date.now());
  }

  private async keepPiece(id: string, piece: Piece, seq: number): Promise<void> {
    const dir = this.dirOf(id);
    const record = this.records.get(id);
    if (!dir || !record) return;
    const pieceId = `${String(seq).padStart(6, "0")}-${piece.stream}-${piece.startMs}-${piece.endMs}`;
    await fs.mkdir(path.join(dir, "pieces"), { recursive: true });
    const file = path.join(dir, "pieces", `${pieceId}.wav`);
    await fs.writeFile(`${file}.part`, encodeWav(piece.pcm));
    await fs.rename(`${file}.part`, file);
    record.pending += 1;
    this.changed(id);
    this.options.broadcast({ kind: "pieces" });
  }

  pause(): Promise<boolean> {
    return this.fenced(() => this.pauseMeeting());
  }

  resume(): Promise<boolean> {
    return this.fenced(() => this.resumeMeeting());
  }

  private async pauseMeeting(): Promise<boolean> {
    const active = this.active;
    if (!active || active.runningSince === null) return false;
    if (!(await active.recorder.setPaused(true).then(() => true, () => false))) return false;
    active.record.recordedMs += Date.now() - active.runningSince;
    active.runningSince = null;
    active.record.resumedAtMs = null;
    active.record.state = "paused";
    active.chunkers.mic.flush();
    active.chunkers.system.flush();
    await this.save(active.record.id);
    this.changed(active.record.id);
    return true;
  }

  private async resumeMeeting(): Promise<boolean> {
    const active = this.active;
    if (!active || active.runningSince !== null) return false;
    if (!(await active.recorder.setPaused(false).then(() => true, () => false))) return false;
    active.runningSince = Date.now();
    active.record.resumedAtMs = active.runningSince;
    active.record.state = "recording";
    await this.save(active.record.id);
    this.changed(active.record.id);
    return true;
  }

  stop(): Promise<MeetingRecord | null> {
    return this.fenced(() => this.stopMeeting(null));
  }

  private async stopMeeting(id: string | null): Promise<MeetingRecord | null> {
    const active = this.active;
    if (!active || (id !== null && active.record.id !== id)) return null;
    this.active = null;
    this.stopping = active;
    clearInterval(active.levels);
    const { record } = active;
    if (active.runningSince !== null) record.recordedMs += Date.now() - active.runningSince;
    record.endedAtMs = Date.now();
    record.resumedAtMs = null;
    record.state = "transcribing";
    this.changed(record.id);
    try {
      await active.recorder.stop().catch((error: Error) => console.warn("[meetings] stopping the recorder failed:", error.message));
      active.chunkers.mic.flush();
      active.chunkers.system.flush();
      await Promise.all([...this.pieceWrites]);
    } finally {
      if (this.stopping === active) this.stopping = null;
    }
    record.pending = (await this.pieceFiles(record.id)).length;
    await this.save(record.id);
    this.changed(record.id);
    void this.maybeWrite(record.id);
    return { ...record };
  }

  async nextPiece(): Promise<MeetingPiece | null> {
    await this.load();
    const now = Date.now();
    const order = [...this.records.values()].filter((record) => record.pending > 0).sort((a, b) => a.startedAtMs - b.startedAtMs);
    for (const record of order) {
      const dir = this.dirOf(record.id)!;
      for (const name of await this.pieceFiles(record.id)) {
        const pieceId = name.slice(0, -4);
        const key = `${record.id}/${pieceId}`;
        if ((this.leases.get(key) ?? 0) > now) continue;
        const match = /^\d+-(mic|system)-(\d+)-(\d+)$/.exec(pieceId);
        if (!match) continue;
        this.leases.set(key, now + LEASE_MS);
        const bytes = await fs.readFile(path.join(dir, "pieces", name)).catch(() => null);
        if (!bytes) {
          this.leases.delete(key);
          continue;
        }
        const wav = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        return { meetingId: record.id, pieceId, stream: match[1] as MeetingStream, startMs: Number(match[2]), endMs: Number(match[3]), wav };
      }
    }
    return null;
  }

  async pieceDone(meetingId: string, pieceId: string, text: string): Promise<void> {
    const dir = this.dirOf(meetingId);
    const record = this.records.get(meetingId);
    const match = /^\d+-(mic|system)-(\d+)-(\d+)$/.exec(pieceId);
    if (!dir || !record || !match) return;
    const file = path.join(dir, "pieces", `${pieceId}.wav`);
    const key = `${meetingId}/${pieceId}`;
    if (!existsSync(file) || this.finishing.has(key)) return;
    this.finishing.add(key);
    try {
      await this.finishPiece(meetingId, pieceId, text, file);
    } finally {
      this.finishing.delete(key);
    }
  }

  private async finishPiece(meetingId: string, pieceId: string, text: string, file: string): Promise<void> {
    const dir = this.dirOf(meetingId)!;
    const record = this.records.get(meetingId)!;
    const match = /^\d+-(mic|system)-(\d+)-(\d+)$/.exec(pieceId)!;
    const said = text.trim();
    if (said) {
      const line: MeetingLine = { stream: match[1] as MeetingStream, startMs: Number(match[2]), endMs: Number(match[3]), text: said };
      await fs.appendFile(path.join(dir, "transcript.jsonl"), `${JSON.stringify(line)}\n`);
      this.options.broadcast({ kind: "line", meetingId, line });
    }
    await fs.rm(file, { force: true });
    this.leases.delete(`${meetingId}/${pieceId}`);
    this.attempts.delete(`${meetingId}/${pieceId}`);
    this.firstFailed.delete(`${meetingId}/${pieceId}`);
    record.pending = (await this.pieceFiles(meetingId)).length;
    await this.save(meetingId);
    this.changed(meetingId);
    void this.maybeWrite(meetingId);
  }

  async pieceFailed(meetingId: string, pieceId: string, message: string): Promise<void> {
    const key = `${meetingId}/${pieceId}`;
    const attempts = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempts);
    this.leases.delete(key);
    if (!this.firstFailed.has(key)) this.firstFailed.set(key, Date.now());
    console.warn(`[meetings] transcribing ${key} failed (${attempts}):`, message);
    if (attempts < MAX_PIECE_ATTEMPTS || Date.now() - this.firstFailed.get(key)! < GIVE_UP_AFTER_MS) return;
    const dir = this.dirOf(meetingId);
    const record = this.records.get(meetingId);
    if (!dir || !record) return;
    await fs.mkdir(path.join(dir, "unheard"), { recursive: true });
    await fs.rename(path.join(dir, "pieces", `${pieceId}.wav`), path.join(dir, "unheard", `${pieceId}.wav`)).catch(() => undefined);
    this.attempts.delete(key);
    this.firstFailed.delete(key);
    record.pending = (await this.pieceFiles(meetingId)).length;
    await this.save(meetingId);
    this.changed(meetingId);
    void this.maybeWrite(meetingId);
  }

  private async requeueUnheard(id: string): Promise<boolean> {
    const dir = this.dirOf(id);
    const record = this.records.get(id);
    if (!dir || !record) return false;
    const names = (await fs.readdir(path.join(dir, "unheard")).catch(() => [] as string[])).filter((name) => name.endsWith(".wav"));
    if (names.length === 0) return false;
    for (const name of names) await fs.rename(path.join(dir, "unheard", name), path.join(dir, "pieces", name)).catch(() => undefined);
    record.pending = (await this.pieceFiles(id)).length;
    record.state = "transcribing";
    await this.save(id);
    this.changed(id);
    this.options.broadcast({ kind: "pieces" });
    return true;
  }

  private async maybeWrite(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.state !== "transcribing" || record.pending > 0 || this.quitting || this.stopping?.record.id === id) return;
    await this.writeNotes(id);
  }

  async enhance(id: string): Promise<boolean> {
    await this.load();
    if (this.active?.record.id === id || this.stopping?.record.id === id) return false;
    if (await this.requeueUnheard(id)) return false;
    return await this.writeNotes(id);
  }

  private async writeNotes(id: string): Promise<boolean> {
    await this.load();
    const record = this.records.get(id);
    if (!record || this.active?.record.id === id || this.writing.has(id)) return false;
    if (record.pending > 0) {
      record.state = "transcribing";
      this.changed(id);
      return false;
    }
    this.writing.add(id);
    const transcript = await this.transcript(id).catch((error: Error) => {
      this.writing.delete(id);
      throw error;
    });
    if (transcript.length === 0 && !record.notes.trim()) {
      this.writing.delete(id);
      record.state = "ready";
      record.enhanced = null;
      await this.save(id);
      this.changed(id);
      return true;
    }
    record.state = "writing";
    delete record.error;
    await this.save(id);
    this.changed(id);
    let written = "";
    let lastSent = 0;
    try {
      const text = await this.options.complete({
        systemPrompt: ENHANCE_SYSTEM_PROMPT,
        userText: enhancePrompt(record, transcript),
        onDelta: (delta) => {
          written += delta;
          const now = Date.now();
          if (now - lastSent < WRITING_EVENT_MS) return;
          lastSent = now;
          this.options.broadcast({ kind: "writing", meetingId: id, text: written });
        },
      });
      const { title, body } = splitTitle(text || written);
      if (!body && !title) throw new Error(t("meetings.errors.noNotes"));
      record.title = title || record.title;
      record.enhanced = body;
      record.enhancedAtMs = Date.now();
      record.state = "ready";
      return true;
    } catch (error) {
      record.state = "failed";
      record.error = (error as Error)?.message || String(error);
      return false;
    } finally {
      this.writing.delete(id);
      await this.save(id);
      this.changed(id);
    }
  }

  async setNotes(id: string, notes: string): Promise<boolean> {
    await this.load();
    const record = this.records.get(id);
    if (!record) return false;
    record.notes = notes.slice(0, 200_000);
    await this.save(id);
    return true;
  }

  async rename(id: string, title: string): Promise<boolean> {
    await this.load();
    const record = this.records.get(id);
    if (!record) return false;
    record.title = title.trim().slice(0, 120);
    await this.save(id);
    this.changed(id);
    return true;
  }

  async remove(id: string): Promise<boolean> {
    await this.load();
    const dir = this.dirOf(id);
    if (!dir || !this.records.has(id) || this.active?.record.id === id) return false;
    this.records.delete(id);
    await (this.writes.get(id) ?? Promise.resolve());
    this.writes.delete(id);
    await fs.rm(dir, { recursive: true, force: true });
    this.options.broadcast({ kind: "deleted", meetingId: id });
    return true;
  }

  folderOf(id?: string): string | null {
    if (id) return this.dirOf(id);
    return this.root();
  }

  async dispose(): Promise<void> {
    this.quitting = true;
    await this.stop();
    await Promise.all([...this.writes.values()]);
  }
}
