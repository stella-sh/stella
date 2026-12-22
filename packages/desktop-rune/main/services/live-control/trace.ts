import { appendFile, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type LiveTrace = (entry: Record<string, unknown>) => void;
export type LiveLog = { write: LiveTrace; readonly on: boolean; set: (on: boolean) => void };

/**
 * A line-by-line log of a test copy's sessions: words, judgements, answers and their times. Only where RUNE_LIVE_TRACE
 * is set, and only on this computer: it holds what was said. The person sees it on the card and can switch it off there.
 */
export const liveLog = (dataDir: () => string | null): LiveLog | null => {
  if (process.env.RUNE_LIVE_TRACE !== '1') return null;
  const at = (name: string) => {
    const dir = dataDir();
    return dir ? path.join(dir, name) : null;
  };
  const isOn = () => {
    const off = at('live-trace.off');
    return !!off && !existsSync(off);
  };
  return {
    get on() {
      return isOn();
    },
    set(on) {
      const off = at('live-trace.off');
      if (!off) return;
      if (on) rmSync(off, { force: true });
      else writeFileSync(off, '');
    },
    write(entry) {
      const file = at('live-trace.jsonl');
      if (file && isOn()) appendFile(file, `${JSON.stringify({ at: Date.now(), ...entry })}\n`, { mode: 0o600 }, () => undefined);
    },
  };
};
