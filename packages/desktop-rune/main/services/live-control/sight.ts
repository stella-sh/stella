import path from 'node:path';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import { screen } from '../../../host/platform/index.ts';

type Place = { x: number; y: number };
export type ScreenWindow = { pid: number; windowId: number; layer: number; owner: string; title: string; frame: LiveRect };
/** One still of a whole display. `tiles` is how bright each small square of it is, for telling two apart. */
export type Shot = {
  picture: string;
  /** Windows Paint: just the drawing, excluding the ribbon and status text. */
  canvas?: string;
  /** The display it shows, in screen points: places in the picture are places in this. */
  area: LiveRect;
  width: number;
  height: number;
  kB: number;
  ms: number;
  tiles: Uint8Array;
  across: number;
  /** The side of one of those squares, in screen points. */
  tile: number;
  windows: ScreenWindow[];
};
/** Something that can be pressed at or near a place, as its app describes it, and how far off it was found. */
export type Under = { role: string; label: string; frame: LiveRect; away: number; pid?: number };

/** The menu item that was pressed or found, or what there is to choose from where the names stopped matching. */
export type MenuPress = { item: string | null; choices: string[] };

type Ask = { op: 'shoot'; area: LiveRect; at: Place; only: number[] | null } | { op: 'patch'; area: LiveRect; across: number; down: number; only: number[] | null } | { op: 'windows'; everywhere: boolean } | { op: 'raise'; pid: number; windowId: number | null } | { op: 'hide'; pid: number; away: boolean } | { op: 'keyboard'; windowId: number } | { op: 'controls'; pid: number; windowId: number } | { op: 'menu'; pid: number; path: string[]; press: boolean } | { op: 'under' | 'inside'; at: Place };
export type SightAsk = Ask & { id: number };
export type SightReply = { id: number; result: MenuPress | Shot | ScreenWindow[] | Under[] | Uint8Array | boolean | null; error?: string };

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
    /** The display a place is on, or the one the pointer is on. `only` (test copies) leaves every app but these out of the picture. */
    shoot: (at: Place | null, only: number[] | null = null) => {
      const { bounds } = screen.getDisplayNearestPoint(at ?? screen.getCursorScreenPoint());
      return ask<Shot>({ op: 'shoot', at: at ?? { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }, only, area: bounds });
    },
    /**
     * Whether a place still looks the way it did in a still: null when that can't be told. Buttons slide away and
     * pop-ups open between the look and the press.
     */
    async still(shot: Shot, around: LiveRect, only: number[] | null = null): Promise<boolean | null> {
      if (!shot.tiles.length || !shot.width) return null;
      const size = shot.tile;
      const down = Math.floor(shot.tiles.length / shot.across);
      const left = Math.max(0, Math.floor((around.x - shot.area.x) / size));
      const top = Math.max(0, Math.floor((around.y - shot.area.y) / size));
      const across = Math.min(shot.across, Math.ceil((around.x + around.width - shot.area.x) / size)) - left;
      const rows = Math.min(down, Math.ceil((around.y + around.height - shot.area.y) / size)) - top;
      if (across < 1 || rows < 1) return null;
      const now = await ask<Uint8Array>({ op: 'patch', area: { x: shot.area.x + left * size, y: shot.area.y + top * size, width: across * size, height: rows * size }, across, down: rows, only });
      if (!now) return null;
      let changed = 0;
      for (let y = 0; y < rows; y++) for (let x = 0; x < across; x++) if (Math.abs(now[y * across + x]! - shot.tiles[(top + y) * shot.across + left + x]!) > MOVED) changed++;
      return changed <= Math.max(1, across * rows * 0.2);
    },
    /** `everywhere`: those on other desktops and put away too. */
    windows: async (everywhere = false) => (await ask<ScreenWindow[]>({ op: 'windows', everywhere })) ?? [],
    raise: async (pid: number, windowId: number | null) => (await ask<boolean>({ op: 'raise', pid, windowId })) ?? false,
    hide: (pid: number, away: boolean) => ask<boolean>({ op: 'hide', pid, away }),
    /** Whether keys go to the app this window belongs to; null when that can't be told. */
    keyboard: (windowId: number) => ask<boolean>({ op: 'keyboard', windowId }),
    controls: async (pid: number, windowId: number) => (await ask<Under[]>({ op: 'controls', pid, windowId })) ?? [],
    under: async (at: Place) => (await ask<Under[]>({ op: 'under', at })) ?? [],
    /** An item in an app's menu bar, by its names from the bar down; "Quit" is found by its key in any language. No names: the bar itself. */
    menu: (pid: number, path: string[], press = false) => ask<MenuPress>({ op: 'menu', pid, path, press }),
    /** What can be pressed in the pop-up or menu at a place. */
    inside: async (at: Place) => (await ask<Under[]>({ op: 'inside', at })) ?? [],
    close: () => {
      if (!gone) worker.terminate();
      lost();
    },
  };
}

/** A button lighting up under the pointer changes less than this; another thing in its place changes more. */
const MOVED = 16;
/** The same for a new picture of the same window (Windows). */
export function samePlace(shot: Shot, now: Pick<Shot, 'tiles' | 'across'>, around: LiveRect): boolean {
  if (now.across !== shot.across || now.tiles.length !== shot.tiles.length) return false;
  const size = shot.area.width / shot.across;
  const down = Math.floor(shot.tiles.length / shot.across);
  const from = { x: Math.max(0, Math.floor((around.x - shot.area.x) / size)), y: Math.max(0, Math.floor((around.y - shot.area.y) / size)) };
  const to = { x: Math.min(shot.across, Math.ceil((around.x + around.width - shot.area.x) / size)), y: Math.min(down, Math.ceil((around.y + around.height - shot.area.y) / size)) };
  let changed = 0;
  for (let y = from.y; y < to.y; y++) for (let x = from.x; x < to.x; x++) if (Math.abs(now.tiles[y * shot.across + x]! - shot.tiles[y * shot.across + x]!) > MOVED) changed++;
  return changed <= Math.max(1, (to.x - from.x) * (to.y - from.y) * 0.2);
}

const NEAR = 6;
/** A caret blinking touches up to three squares. */
const MOST = 3;

/** Whether two stills show the same thing inside these places (everywhere when none are given). */
export function sameShot(a: Shot, b: Shot, places: LiveRect[] | null): boolean {
  if (a.canvas && b.canvas && a.canvas !== b.canvas) return false;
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