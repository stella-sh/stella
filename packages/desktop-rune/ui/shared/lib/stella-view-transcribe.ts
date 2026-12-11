// The views host asks Stella's chat UI to transcribe a view's audio (`stella.transcribe`) with the same
// dictation routes the composer uses (Stella's own, a key, or this computer's model): the host runs in the same
// realm as the UI and dispatches this event on `window`; ViewsAccountBridge answers it.
export const STELLA_VIEW_TRANSCRIBE_EVENT = "stella:view-transcribe";

export type StellaViewTranscript = { text: string; segments: Array<{ start: number; end: number; text: string }> };

export type StellaViewTranscribeDetail = {
  /** 16 kHz mono 16-bit WAV. */
  wav: ArrayBuffer;
  resolve: (transcript: StellaViewTranscript) => void;
  reject: (error: Error) => void;
  /** Set by the listener that takes the request, as it takes it. */
  taken?: boolean;
};
