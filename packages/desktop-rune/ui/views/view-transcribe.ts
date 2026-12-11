// `stella.transcribe` for views, wherever the chat UI runs (desktop, web, phone): the recording goes through the same
// dictation routes as the composer (Stella's own, a key someone added, or this computer's model), cut at pauses for
// long audio (show-stella/capture-transcript), and comes back as text with segments timed in seconds.
import type { StellaViewTranscript } from "@/shared/lib/stella-view-transcribe";

export async function viewTranscript(wav: ArrayBuffer): Promise<StellaViewTranscript> {
  const { transcribeCapture } = await import("@/features/show-stella/capture-transcript");
  const result = await transcribeCapture(wav);
  if (result.missing) throw new Error(result.missing.reason);
  return {
    text: result.text.trim(),
    segments: result.segments.map((s) => ({ start: Math.round(s.t0) / 1000, end: Math.round(s.t1) / 1000, text: s.text })),
  };
}
