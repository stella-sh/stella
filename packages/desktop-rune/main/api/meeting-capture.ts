import { shell } from "../../host/platform/index.ts";
import path from "node:path";
import { promises as fs } from "node:fs";
import type { MeetingCaptureController } from "../services/meeting-capture-controller.js";
import { MeetingCaptureController as MeetingCaptureControllerCtor } from "../services/meeting-capture-controller.js";
import type { MeetingStartResult, MeetingStatus, MeetingStopResult } from "@stella/contracts/desktop/desktop-types";

export type MeetingCaptureApiOptions = {
  getStellaDataDir: () => string | null;
  getController: () => MeetingCaptureController | null;
  setController: (controller: MeetingCaptureController | null) => void;
};

const ensureController = (
  options: MeetingCaptureApiOptions,
): MeetingCaptureController | null => {
  const existing = options.getController();
  if (existing) return existing;
  const home = options.getStellaDataDir();
  if (!home) return null;
  const next = new MeetingCaptureControllerCtor(home);
  options.setController(next);
  return next;
};

export const createMeetingCaptureApi = (options: MeetingCaptureApiOptions) => ({
  meetings: {
    status: async (): Promise<MeetingStatus> => {
      const controller = ensureController(options);
      if (!controller) {
        return { available: false } as const;
      }
      return await controller.status();
    },
    start: async (payload?: { sessionId?: string; segmentSeconds?: number }): Promise<MeetingStartResult> => {
      const controller = ensureController(options);
      if (!controller) {
        return { ok: false, reason: "no-stella-home" } as const;
      }
      return await controller.start({
        sessionId: payload?.sessionId,
        segmentSeconds: payload?.segmentSeconds,
      });
    },
    pause: async () => {
      const controller = ensureController(options);
      if (!controller) return { ok: false } as const;
      return { ok: await controller.pause() } as const;
    },
    resume: async () => {
      const controller = ensureController(options);
      if (!controller) return { ok: false } as const;
      return { ok: await controller.resume() } as const;
    },
    stop: async (): Promise<MeetingStopResult> => {
      const controller = ensureController(options);
      if (!controller) {
        return { ok: false, reason: "no-stella-home" } as const;
      }
      return await controller.stop();
    },
    openFolder: async (payload?: { sessionId?: string }) => {
      const home = options.getStellaDataDir();
      if (!home) return { ok: false } as const;
      const dir = payload?.sessionId
        ? path.join(home, "meetings", payload.sessionId)
        : path.join(home, "meetings");
      try {
        await fs.mkdir(dir, { recursive: true });
      } catch {}
      shell.openPath(dir);
      return { ok: true } as const;
    },
  },
});
