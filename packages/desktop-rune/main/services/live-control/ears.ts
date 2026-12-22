import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const SLOW_MS = 3_000;
/** Its first start on a Mac takes minutes; the microphone doesn't wait for that, and uses the usual transcription. */
const READY_MS = 1_200;

export type LiveEars = { ready(): Promise<boolean>; words(pcm: Uint8Array): Promise<string | null> };

/**
 * Words from this Mac's own speech model, for a copy that names the program holding it (RUNE_LIVE_EARS). It stays loaded
 * for as long as the copy runs, answers one clip at a time, and nothing it hears leaves the Mac.
 *
 * To it: the clip's number and its size in bytes (32 bits each), then 16 kHz 16-bit sound. From it: a line per answer.
 */
export function liveEars(): LiveEars | null {
  const program = process.platform === 'darwin' ? process.env.RUNE_LIVE_EARS : undefined;
  if (!program || !existsSync(program)) return null;
  const waiting = new Map<number, (text: string | null) => void>();
  let next = 0;
  let gone = false;
  let opened: (ready: boolean) => void = () => undefined;
  const ready = new Promise<boolean>((resolve) => {
    opened = resolve;
  });
  const child = Bun.spawn([program], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const end = () => {
    gone = true;
    opened(false);
    for (const answer of waiting.values()) answer(null);
    waiting.clear();
  };
  void (async () => {
    const decoder = new TextDecoder();
    let held = '';
    for await (const chunk of child.stdout) {
      held += decoder.decode(chunk, { stream: true });
      const lines = held.split('\n');
      held = lines.pop()!;
      for (const line of lines) {
        const said = JSON.parse(line) as { ready?: boolean; id?: number; text?: string | null };
        if (said.ready) opened(true);
        if (said.id === undefined) continue;
        waiting.get(said.id)?.(said.text ?? null);
        waiting.delete(said.id);
      }
    }
  })().then(end, end);
  return {
    ready: () => (gone ? Promise.resolve(false) : Promise.race([ready, delay(READY_MS, false)])),
    words(pcm) {
      if (gone) return Promise.resolve(null);
      const id = (next = (next + 1) >>> 0);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          resolve(null);
        }, SLOW_MS);
        waiting.set(id, (text) => {
          clearTimeout(timer);
          resolve(text);
        });
        const head = new DataView(new ArrayBuffer(8));
        head.setUint32(0, id, true);
        head.setUint32(4, pcm.byteLength, true);
        child.stdin.write(new Uint8Array(head.buffer));
        child.stdin.write(pcm);
        void child.stdin.flush();
      });
    },
  };
}