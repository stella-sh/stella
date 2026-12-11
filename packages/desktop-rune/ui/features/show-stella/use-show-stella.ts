import { useCallback, useEffect, useRef, useState } from "react";
import type { ShowCaptureAttachment } from "@stella/contracts";
import type {
  ShowStellaIntro,
  ShowStellaSendRequest,
  ShowStellaStatus,
  ShowStellaTranscript,
} from "@stella/contracts/desktop/show-stella";
import type { ChatContext } from "@/shared/types/desktop";
import { transcribeCapture } from "./capture-transcript";

const api = () => window.desktop?.showStella;

const MAX_TAKEN_IDS = 128;

const taken: Set<string> = ((globalThis as { __stellaShowStellaTaken?: Set<string> })
  .__stellaShowStellaTaken ??= new Set<string>());

const markTaken = (id: string): boolean => {
  if (taken.has(id)) return false;
  taken.add(id);
  if (taken.size > MAX_TAKEN_IDS) {
    const oldest = taken.values().next().value;
    if (oldest !== undefined) taken.delete(oldest);
  }
  return true;
};

const prepare = async (captureId: string, hasAudio: boolean) => {
  const showStella = api();
  if (!showStella || !markTaken(captureId)) return;
  let transcript: ShowStellaTranscript;
  try {
    const wav = hasAudio ? await showStella.readAudio({ captureId }) : null;
    transcript = await transcribeCapture(wav);
  } catch (error) {
    console.warn("[show-stella] no transcript:", (error as Error)?.message);
    transcript = {
      source: "none",
      text: "",
      segments: [],
      words: [],
      missing: { reason: "The words couldn't be transcribed." },
    };
  }
  await showStella.build({ captureId, transcript }).catch((error: unknown) => {
    console.warn("[show-stella] build failed:", (error as Error)?.message);
  });
};

export function useShowStellaRecordings() {
  useEffect(() => {
    const showStella = api();
    if (!showStella) return;
    const off = showStella.onRecorded(({ captureId, hasAudio }) => void prepare(captureId, hasAudio));
    void showStella
      .pending()
      .then(({ recordings }) => {
        for (const { captureId, hasAudio } of recordings) void prepare(captureId, hasAudio);
      })
      .catch(() => undefined);
    return off;
  }, []);
}

const SEND_ATTEMPTS = 40;
const SEND_RETRY_MS = 500;

export function useShowStellaSends(
  send: (text: string, context: ChatContext) => Promise<boolean>,
) {
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const showStella = api();
    if (!showStella) return;
    const handle = async (request: ShowStellaSendRequest) => {
      if (!markTaken(request.requestId)) return;
      let ok = false;
      for (let attempt = 0; attempt < SEND_ATTEMPTS && !ok; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_MS));
        ok = await sendRef
          .current(request.note, { window: null, showCaptures: [request.capture] })
          .catch(() => false);
      }
      await showStella.sent({ requestId: request.requestId, ok }).catch(() => undefined);
    };
    const off = showStella.onSend((request) => void handle(request));
    void showStella
      .pending()
      .then(({ sends }) => {
        for (const request of sends) void handle(request);
      })
      .catch(() => undefined);
    return off;
  }, []);
}

export function useShowStellaStatus(): ShowStellaStatus | null {
  const [status, setStatus] = useState<ShowStellaStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    void api()
      ?.status()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return status;
}

export const toggleShowStella = () => api()?.toggle();

/** Record screen's first-use intro: open while main holds it open (pulled on mount, then pushed). */
export function useShowStellaIntro(): { intro: ShowStellaIntro | null; answer: (start: boolean) => void } {
  const [intro, setIntro] = useState<ShowStellaIntro | null>(null);
  useEffect(() => {
    const showStella = api();
    if (!showStella) return;
    let live = true;
    const off = showStella.onIntro((next) => {
      if (live) setIntro(next);
    });
    void Promise.resolve(showStella.intro())
      .then((next) => {
        if (live) setIntro((current) => current ?? next);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      off();
    };
  }, []);
  const answer = useCallback((start: boolean) => {
    setIntro((current) => (current ? { ...current, open: false } : current));
    void Promise.resolve(api()?.answerIntro({ start })).catch(() => undefined);
  }, []);
  return { intro, answer };
}

export const expandShowCaptures = (context: ChatContext | null | undefined): ChatContext | null => {
  if (!context) return null;
  const captures = context.showCaptures;
  if (!captures?.length) return context;
  const { showCaptures: _captures, ...rest } = context;
  const ready = captures.filter(
    (capture): capture is ShowCaptureAttachment & { contactSheet: NonNullable<ShowCaptureAttachment["contactSheet"]> } =>
      capture.status === "ready" && Boolean(capture.contactSheet),
  );
  if (ready.length === 0) return rest;
  return {
    ...rest,
    regionScreenshots: [
      ...(rest.regionScreenshots ?? []),
      ...ready.map((capture) => ({
        dataUrl: capture.contactSheet.previewUrl,
        previewUrl: capture.contactSheet.previewUrl,
        filePath: capture.contactSheet.path,
        width: capture.contactSheet.width,
        height: capture.contactSheet.height,
      })),
    ],
    captureSummaries: [
      ...(rest.captureSummaries ?? []),
      ...ready.map((capture) => capture.summary ?? "").filter(Boolean),
    ],
    files: [
      ...(rest.files ?? []),
      ...ready.flatMap((capture) =>
        capture.saveVideoToDrive && capture.video
          ? [
              {
                name: capture.video.name,
                size: capture.video.size,
                mimeType: capture.video.mimeType,
                dataUrl: "",
                path: capture.video.path,
              },
            ]
          : [],
      ),
    ],
  };
};

