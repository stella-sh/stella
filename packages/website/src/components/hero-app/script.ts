import type { StellaCharacterState } from "@/components/landing/stella-character";
import type { DemoCard, DemoStep } from "@/lib/demo";

/** What the replica shows: the chat's rows (under the app's welcome message) and the beats that play them. */
export type AppRow =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; files?: string[]; previews?: { src: string; alt: string }[] }
  | { kind: "card"; card: DemoCard };

export type AppStatus = { status: string; pose: StellaCharacterState };

export type AppBeat =
  /** A caption over the window (the page's, not the app's). */
  | { type: "caption"; text: string }
  /** Type the user row's text into the composer and send it. */
  | { type: "send"; row: number; typeMs?: number; running?: number }
  /** The working indicator: its statuses in turn (none: the mark alone, as a short turn shows). A task also lights the top bar's Stella bubble. */
  | { type: "work"; steps: AppStatus[]; task?: boolean; duration?: number }
  /** The row arrives (a reply takes the indicator's place), then stays for `read` ms. */
  | { type: "show"; row: number; read: number; running?: number };

export type AppScript = { inProgress?: boolean; rows: AppRow[]; beats: AppBeat[] };

const readMs = (text: string) => Math.max(1400, Math.min(3600, text.split(/\s+/).length * 150));

/** A page demo (lib/demo DemoStep[]) as the replica plays it. */
export function scriptFromDemo(steps: DemoStep[]): AppScript {
  const rows: AppRow[] = [];
  const beats: AppBeat[] = [];
  let worked = false;
  for (const step of steps) {
    if ("caption" in step) beats.push({ type: "caption", text: step.caption });
    else if ("you" in step) {
      rows.push({ kind: "user", text: step.you });
      beats.push({ type: "send", row: rows.length - 1 });
      worked = false;
    } else if ("stella" in step) {
      if (!step.stella.trim() && !step.files?.length) continue;
      if (!worked) beats.push({ type: "work", steps: [] });
      rows.push({ kind: "assistant", text: step.stella, ...(step.files?.length ? { files: step.files } : {}) });
      beats.push({ type: "show", row: rows.length - 1, read: readMs(step.stella) });
      worked = false;
    } else if ("task" in step) {
      beats.push({ type: "work", task: true, steps: [step.task, ...step.rows].map((status) => ({ status, pose: "working" as const })) });
      worked = true;
    } else if ("card" in step) {
      rows.push({ kind: "card", card: step.card });
      beats.push({ type: "show", row: rows.length - 1, read: 1400 });
    }
  }
  return { rows, beats };
}