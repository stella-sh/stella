// Transcribes meetings as they are recorded: main cuts the recording into pieces at pauses, and this
// takes them one at a time and hands back the words. It uses the dictation route, preferring this
// computer's own speech model (Phonon on Linux and Windows, Apple's on macOS), which is free, keeps
// the meeting on the computer and needs no key; without one it uses the dictation route the person
// has (Stella's, or their own key). Mounted once for the window (app/routes/root.tsx), so a meeting
// keeps being transcribed while its tab is closed.

import { useEffect } from "react";
import type { MeetingPiece } from "@stella/contracts/desktop/meetings";
import { transcribeDictation } from "@/features/dictation/services/dictation-transcriber";
import { localModelDictation, onDeviceDictationAvailable, transcribeOnDevice } from "@/features/dictation/services/on-device-dictation";
import { meetingsApi, reportTranscribeError } from "./meetings-store";

const POLL_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;

/** A transcriber's stand-ins for no speech ("[music]", "(silence)"). */
const spoken = (text: string): string => (/^\s*(?:[[(][^\])]*[\])][\s.]*)+$/.test(text) ? "" : text.trim());

const transcribePiece = async (piece: MeetingPiece): Promise<string> => {
  const local = (await localModelDictation()) || (await onDeviceDictationAvailable());
  if (local) return spoken((await transcribeOnDevice(piece.wav)).text);
  return spoken(await transcribeDictation(piece.wav));
};

let running = false;
let wake: (() => void) | null = null;
let mounted = 0;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      wake = null;
      resolve();
    }
    wake = done;
  });

const loop = async () => {
  if (running) return;
  running = true;
  let backoff = 0;
  try {
    while (mounted > 0) {
      const api = meetingsApi();
      const piece = api ? await api.nextPiece().catch(() => null) : null;
      if (!api || !piece) {
        await sleep(POLL_MS);
        continue;
      }
      try {
        const text = await transcribePiece(piece);
        await api.pieceDone({ meetingId: piece.meetingId, pieceId: piece.pieceId, text });
        reportTranscribeError(null);
        backoff = 0;
      } catch (error) {
        const message = (error as Error)?.message || String(error);
        reportTranscribeError(message);
        await api.pieceFailed({ meetingId: piece.meetingId, pieceId: piece.pieceId, message }).catch(() => undefined);
        backoff = Math.min(MAX_BACKOFF_MS, backoff ? backoff * 2 : 2_000);
        await sleep(backoff);
      }
    }
  } finally {
    running = false;
  }
};

export function MeetingTranscriber() {
  useEffect(() => {
    const api = meetingsApi();
    if (!api) return;
    mounted += 1;
    const off = api.onChanged((event) => {
      if (event.kind === "pieces") wake?.();
    });
    void loop();
    return () => {
      mounted -= 1;
      off();
    };
  }, []);
  return null;
}
