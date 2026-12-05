export const STELLA_VIEW_TRANSCRIBE_EVENT = "stella:view-transcribe";

export type StellaViewTranscript = { text: string; segments: Array<{ start: number; end: number; text: string }> };

export type StellaViewTranscribeDetail = {
  wav: ArrayBuffer;
  resolve: (transcript: StellaViewTranscript) => void;
  reject: (error: Error) => void;
  taken?: boolean;
};
