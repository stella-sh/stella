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
