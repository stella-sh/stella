import path from 'node:path';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import { screen } from '../../../host/platform/index.ts';

type Place = { x: number; y: number };
export type ScreenWindow = { pid: number; windowId: number; layer: number; owner: string; frame: LiveRect };
/** One still of a whole display. `tiles` is how bright each small square of it is, for telling two apart. */
export type Shot = {
  picture: string;
  /** The display it shows, in screen points: places in the picture are places in this. */
  area: LiveRect;
  width: number;
  height: number;
  kB: number;
  ms: number;
  tiles: Uint8Array;
  across: number;
  windows: ScreenWindow[];
};
/** Something that can be pressed at or near a place, as its app describes it, and how far off it was found. */
export type Under = { role: string; label: string; frame: LiveRect; away: number };

type Ask = { op: 'shoot'; area: LiveRect; at: Place; only: number[] | null } | { op: 'windows' } | { op: 'under' | 'inside'; at: Place };
export type SightAsk = Ask & { id: number };
export type SightReply = { id: number; result: Shot | ScreenWindow[] | Under[] | null; error?: string };

const ANSWER_MS = 2_500;

export type Sight = ReturnType<typeof openSight>;

/** The Mac's screen, as stills taken when they are asked for. */
export function openSight() {
  const worker = new Worker(path.join(import.meta.dir, 'sight-worker.ts'));
  const waiting = new Map<number, (reply: SightReply | null) => void>();
  let seq = 0;
  let gone = false;
  const lost = () => {
    gone = true;
    for (const settle of waiting.values()) settle(null);
    waiting.clear();
  };
  worker.onmessage = ({ data }: MessageEvent<SightReply>) => {
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  worker.onerror = lost;
  const ask = async <T>(what: Ask): Promise<T | null> => {
    if (gone) return null;
    const id = ++seq;
    const reply = await new Promise<SightReply | null>((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve(null);
      }, ANSWER_MS);
      waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      worker.postMessage({ id, ...what });
    });
    if (reply?.error) console.warn('[live-control] sight', reply.error);
    return (reply?.result as T | undefined) ?? null;
  };
  return {
    alive: () => !gone,
    /** The display a place is on. `only` (test copies) leaves every app but these out of the picture. */
    shoot: (at: Place, only: number[] | null = null) => ask<Shot>({ op: 'shoot', at, only, area: screen.getDisplayNearestPoint(at).bounds }),
    windows: async () => (await ask<ScreenWindow[]>({ op: 'windows' })) ?? [],
    under: async (at: Place) => (await ask<Under[]>({ op: 'under', at })) ?? [],
    /** What can be pressed in the pop-up or menu at a place. */
    inside: async (at: Place) => (await ask<Under[]>({ op: 'inside', at })) ?? [],
    close: () => {
      if (!gone) worker.terminate();
      lost();
    },
  };
}

const NEAR = 6;
/** A caret blinking touches up to three squares. */
const MOST = 3;

/** Whether two stills show the same thing inside these places (everywhere when none are given). */
export function sameShot(a: Shot, b: Shot, places: LiveRect[] | null): boolean {
  if (a.tiles.length !== b.tiles.length || a.area.x !== b.area.x || a.area.y !== b.area.y) return false;
  const size = a.area.width / a.across;
  let changed = 0;
  for (let i = 0; i < a.tiles.length; i++) {
    if (Math.abs(a.tiles[i]! - b.tiles[i]!) <= NEAR) continue;
    if (places) {
      const x = a.area.x + ((i % a.across) + 0.5) * size;
      const y = a.area.y + (Math.floor(i / a.across) + 0.5) * size;
      if (!places.some((p) => x >= p.x && x <= p.x + p.width && y >= p.y && y <= p.y + p.height)) continue;
    }
    if (++changed > MOST) return false;
  }
  return true;
}