import { translateNow } from "@/shared/i18n";
import type { MediaPage } from "../../../../host/media/media-page";
import type { SharedMicrophoneLease } from "../../../../host/media/page/dom/features/voice/services/shared-microphone";
import { isMicrophoneEnabled } from "../../../../host/media/page/dom/features/voice/services/shared-microphone";
import type { HandleRef } from "../../../../host/media/protocol";
import { PageMediaStream, useMediaPage } from "../../../host/media-client";

export * from "../../../../host/media/page/dom/features/voice/services/shared-microphone";

let warmHold: { media: MediaPage; release: () => void } | null = null;
let desiredKeepWarm = false;
let keepWarmEpoch = 0;
let keepWarmQueue: Promise<void> = Promise.resolve();

export async function acquireSharedMicrophone(): Promise<SharedMicrophoneLease> {
  if (!isMicrophoneEnabled()) {
    throw new Error(translateNow("features.voice.errors.microphoneDisabled"));
  }
  // A test copy given a stand-in microphone never opens the real one. Only Chromium's media page has a stand-in of its own.
  const standIn = process.env.RUNE_TEST_MIC?.trim();
  if (standIn && standIn !== "real" && process.platform !== "linux") throw new Error("This copy has a stand-in microphone, so the real one stays closed.");
  const { media, release } = await useMediaPage();
  let lease: { lease: HandleRef; stream: HandleRef };
  try {
    lease = await media.invoke<{ lease: HandleRef; stream: HandleRef }>("acquireSharedMicrophone");
  } catch (error) {
    release();
    throw error;
  }
  const stream = new PageMediaStream(lease.stream, media);
  let released = false;
  return {
    stream: stream as unknown as MediaStream,
    release(options) {
      if (released) return;
      released = true;
      void media.invoke("releaseMicrophone", [lease.lease, options ?? null]).catch(() => undefined).finally(release);
    },
  };
}

export function setSharedMicrophoneKeepWarm(keepWarm: boolean): Promise<void> {
  desiredKeepWarm = keepWarm;
  const epoch = ++keepWarmEpoch;
  const step = keepWarmQueue.catch(() => undefined).then(async () => {
    if (epoch !== keepWarmEpoch) return;
    if (desiredKeepWarm) {
      if (warmHold) return;
      const { media, release } = await useMediaPage();
      if (!desiredKeepWarm || epoch !== keepWarmEpoch) {
        release();
        return;
      }
      try {
        await media.invoke("setSharedMicrophoneKeepWarm", [true]);
      } catch (error) {
        release();
        throw error;
      }
      if (!desiredKeepWarm || epoch !== keepWarmEpoch) {
        await media.invoke("setSharedMicrophoneKeepWarm", [false]).catch(() => undefined);
        release();
        return;
      }
      warmHold = { media, release };
      return;
    }
    const hold = warmHold;
    if (!hold) return;
    warmHold = null;
    await hold.media.invoke("setSharedMicrophoneKeepWarm", [false]).catch(() => undefined);
    hold.release();
  });
  keepWarmQueue = step.catch(() => undefined);
  return step;
}
