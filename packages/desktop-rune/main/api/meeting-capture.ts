import { shell } from "../../host/platform/index.ts";
import { promises as fs } from "node:fs";
import type { MeetingCaptureController } from "../services/meeting-capture-controller.js";
import { MeetingsService } from "../services/meetings/meetings-service.js";
import type { MeetingLevels, MeetingsChanged } from "@stella/contracts/desktop/meetings";
import { meetingLevels, meetingsChanged } from "./events.js";
import { subscribe } from "./define.js";

type WindowLike = Parameters<typeof meetingsChanged.broadcast>[0] extends Iterable<infer W> ? W : never;

type OneShotRunner = {
  runOneShotCompletion(request: {
    agentType: string;
    systemPrompt?: string;
    userText: string;
    maxOutputTokens?: number;
    streamId?: string;
    allowTrial?: boolean;
  }): Promise<{ text: string }>;
  onOneShotDelta?(listener: (event: { streamId?: string; delta?: unknown }) => void): () => void;
};

export type MeetingCaptureApiOptions = {
  getStellaDataDir: () => string | null;
  getController: () => MeetingCaptureController | null;
  setController: (controller: MeetingCaptureController | null) => void;
  getAllWindows: () => Iterable<WindowLike>;
  getRunner: () => OneShotRunner | null;
  setService: (service: MeetingsService) => void;
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The Meetings app: recording, transcribing in pieces, Stella's notes and the saved meetings. */
export const createMeetingCaptureApi = (options: MeetingCaptureApiOptions) => {
  const service = new MeetingsService({
    getStellaDataDir: options.getStellaDataDir,
    broadcast: (event: MeetingsChanged) => meetingsChanged.broadcast(options.getAllWindows(), event),
    broadcastLevels: (levels: MeetingLevels) => meetingLevels.broadcast(options.getAllWindows(), levels),
    getCaptureController: options.getController,
    setCaptureController: options.setController,
    complete: async ({ systemPrompt, userText, onDelta }) => {
      const runner = options.getRunner();
      if (!runner) throw new Error("Stella isn't ready yet. Try again in a moment.");
      const streamId = runner.onOneShotDelta ? `meeting-notes-${crypto.randomUUID()}` : undefined;
      const stop = streamId
        ? runner.onOneShotDelta!((event) => {
            if (event?.streamId === streamId && typeof event.delta === "string") onDelta(event.delta);
          })
        : null;
      try {
        const { text } = await runner.runOneShotCompletion({
          agentType: "general",
          systemPrompt,
          userText,
          maxOutputTokens: 8_000,
          // Someone signed out with no AI chosen still gets notes, on the device's free trial like chat.
          allowTrial: true,
          ...(streamId ? { streamId } : {}),
        });
        return text;
      } finally {
        stop?.();
      }
    },
  });
  options.setService(service);
  return {
    meetings: {
      overview: () => service.overview(),
      list: () => service.list(),
      get: (payload: { id: string }) => service.get(text(payload?.id)),
      start: () => service.start(),
      pause: () => service.pause(),
      resume: () => service.resume(),
      stop: () => service.stop(),
      setNotes: (payload: { id: string; notes: string }) => service.setNotes(text(payload?.id), text(payload?.notes)),
      rename: (payload: { id: string; title: string }) => service.rename(text(payload?.id), text(payload?.title)),
      remove: (payload: { id: string }) => service.remove(text(payload?.id)),
      enhance: (payload: { id: string }) => service.enhance(text(payload?.id)),
      nextPiece: () => service.nextPiece(),
      pieceDone: (payload: { meetingId: string; pieceId: string; text: string }) => service.pieceDone(text(payload?.meetingId), text(payload?.pieceId), text(payload?.text)),
      pieceFailed: (payload: { meetingId: string; pieceId: string; message: string }) => service.pieceFailed(text(payload?.meetingId), text(payload?.pieceId), text(payload?.message)),
      openFolder: async (payload?: { id?: string }) => {
        const dir = service.folderOf(payload?.id ? text(payload.id) : undefined);
        if (!dir) return { ok: false } as const;
        await fs.mkdir(dir, { recursive: true }).catch(() => undefined);
        shell.openPath(dir);
        return { ok: true } as const;
      },
      onChanged: subscribe(meetingsChanged),
      onLevels: subscribe(meetingLevels),
    },
  };
};
