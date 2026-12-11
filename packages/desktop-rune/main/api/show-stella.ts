import type {
  ShowStellaBuildResult,
  ShowStellaIntro,
  ShowStellaOverlayInfo,
  ShowStellaRecorded,
  ShowStellaRecorderResult,
  ShowStellaReviewAction,
  ShowStellaSendRequest,
  ShowStellaStatus,
  ShowStellaTranscript,
} from "@stella/contracts/desktop/show-stella";
import {
  ShowStellaController,
  type ShowStellaControllerOptions,
} from "../services/show-stella/show-stella-controller.js";
import { fromWindow, notifyFromWindow, subscribe, type Caller } from "./define.js";
import {
  showStellaInk,
  showStellaIntro,
  showStellaOverlayState,
  showStellaRecorded,
  showStellaSend,
  showStellaStopRecorder,
} from "./events.js";

type ShowStellaApiOptions = ShowStellaControllerOptions & {
  isOverlay: (caller: Caller) => boolean;
};

export const createShowStellaApi = (options: ShowStellaApiOptions) => {
  const controller = new ShowStellaController(options);
  const overlayRequest =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (caller: Caller, ...args: A): R => {
      if (!options.isOverlay(caller)) {
        throw new Error(`Blocked untrusted showStella:${name} request.`);
      }
      return fn(...args);
    };
  const overlayNotice =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (caller: Caller, ...args: A) => {
      if (options.isOverlay(caller)) fn(...args);
    };

  controller.registerShortcut();
  return {
    controller,
    api: {
      showStella: {
        status: (): ShowStellaStatus => controller.status(),
        toggle: async () => ({ ok: await controller.toggle() }),
        intro: (): ShowStellaIntro => controller.intro(),
        answerIntro: async (payload: { start: boolean }) => ({
          ok: await controller.answerIntro(Boolean(payload?.start)),
        }),
        onIntro: subscribe(showStellaIntro),
        readAudio: async (payload: { captureId: string }): Promise<ArrayBuffer | null> =>
          controller.readAudio(payload.captureId),
        build: async (payload: {
          captureId: string;
          transcript: ShowStellaTranscript;
        }): Promise<ShowStellaBuildResult> =>
          controller.build(payload.captureId, payload.transcript),
        onRecorded: subscribe(showStellaRecorded),
        onOverlayState: subscribe(showStellaOverlayState),
        onInk: subscribe(showStellaInk),
        onStopRecorder: subscribe(showStellaStopRecorder),
        sendFrame: notifyFromWindow(
          overlayNotice((payload: { captureId: string; t: number; jpeg: ArrayBuffer }) => {
            controller.frame(payload.captureId, payload.t, payload.jpeg);
          }),
        ),
        sendVideoChunk: notifyFromWindow(
          overlayNotice(
            (payload: { captureId: string; chunk: ArrayBuffer; mimeType: string }) => {
              controller.videoChunk(payload.captureId, payload.chunk, payload.mimeType);
            },
          ),
        ),
        recorderStarted: notifyFromWindow(
          overlayNotice((payload: { captureId: string; atMs: number }) => {
            controller.recorderStarted(payload.captureId, payload.atMs);
          }),
        ),
        recorderStopped: fromWindow(
          overlayRequest("recorderStopped", (result: ShowStellaRecorderResult) => {
            controller.recorderStopped(result);
            return { ok: true } as const;
          }),
        ),
        recorderFailed: notifyFromWindow(
          overlayNotice((payload: { captureId: string; message: string }) => {
            controller.recorderFailed(payload.captureId, payload.message);
          }),
        ),
        done: notifyFromWindow(
          overlayNotice(() => {
            void controller.stop(false);
          }),
        ),
        review: fromWindow(
          overlayRequest("review", async (payload: ShowStellaReviewAction) => ({
            ok: await controller.review(payload),
          })),
        ),
        setReviewFocusable: notifyFromWindow(
          overlayNotice((payload: { focusable: boolean }) => {
            controller.setReviewFocusable(Boolean(payload?.focusable));
          }),
        ),
        pending: (): Promise<{
          recordings: ShowStellaRecorded[];
          sends: ShowStellaSendRequest[];
        }> | { recordings: ShowStellaRecorded[]; sends: ShowStellaSendRequest[] } =>
          controller.pendingRecordings(),
        onSend: subscribe(showStellaSend),
        sent: (payload: { requestId: string; ok: boolean }) => {
          controller.sent(payload.requestId, payload.ok);
          return { ok: true } as const;
        },
        overlayInfo: notifyFromWindow(
          overlayNotice((payload: ShowStellaOverlayInfo) => {
            controller.overlayInfo(payload);
          }),
        ),
      },
    },
  };
};
