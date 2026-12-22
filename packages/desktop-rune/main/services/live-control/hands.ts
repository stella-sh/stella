import { setTimeout as delay } from 'node:timers/promises';
import { LiveHelperError, type LiveHelper } from './helper.js';
import { clickAt, dragThrough, personDone, pressKey, scrollAt, typeText, type Place } from './keys.js';
import type { Control, Scene } from './scene.js';

/** What Live control works the computer with. Places are screen points. */
export type Hands = {
  click: (scene: Scene, at: Place, control: Control | null, side: 'left' | 'right', count: number) => Promise<void>;
  /** Puts the cursor in a field. */
  focus: (scene: Scene, control: Control, at: Place) => Promise<void>;
  /** Replaces what is in a field. */
  fill: (scene: Scene, control: Control, at: Place, text: string) => Promise<void>;
  type: (scene: Scene, text: string, signal: AbortSignal) => Promise<void>;
  key: (scene: Scene, chord: string) => Promise<void>;
  scroll: (scene: Scene, at: Place, control: Control | null, direction: 'up' | 'down' | 'left' | 'right', pages: number) => Promise<void>;
  drag: (scene: Scene, places: Place[], ms: number) => Promise<void>;
  /** An action that failed after nobody was waiting for it any more. Told once. */
  failed: () => unknown;
};

/** The person's real pointer and keyboard, on whatever is in front. */
export function realHands(signal: () => AbortSignal): Hands {
  const click: Hands['click'] = async (_scene, at, _control, side, count) => {
    await personDone(signal());
    await clickAt(at, side, count);
  };
  const key = (chord: string) => {
    if (!pressKey(chord)) throw new Error(`there is no key "${chord}"`);
  };
  return {
    click,
    focus: (scene, control, at) => click(scene, at, control, 'left', 1),
    async fill(scene, control, at, text) {
      if (!control.focused) {
        await click(scene, at, control, 'left', 1);
        await delay(60, undefined, { signal: signal() });
      }
      key('cmd+a');
      await delay(20, undefined, { signal: signal() });
      await typeText(text, signal());
    },
    type: (_scene, text, stop) => typeText(text, stop),
    key: async (_scene, chord) => key(chord),
    async scroll(_scene, at, _control, direction, pages) {
      await personDone(signal());
      scrollAt(at, direction, pages);
    },
    async drag(_scene, places, ms) {
      await personDone(signal());
      await dragThrough(places, ms);
    },
    failed: () => null,
  };
}

const PRESS_MS = 110;

/** Actions addressed to one window through its helper: Windows, until its hands work the real pointer too. */
export function windowHands(helper: () => LiveHelper): Hands {
  let late: unknown = null;
  /** They said stop: no other way of doing it is tried, and it isn't told as a failure. */
  const stopped = (error: unknown) => error instanceof LiveHelperError && error.code === 'stopped';
  /** A press can hold its app for a third of a second while the button animates; it has landed long before. */
  const press = async (done: Promise<unknown>) => {
    let landed = false;
    void done.catch((error: unknown) => {
      if (landed && !stopped(error)) late = error;
    });
    await Promise.race([done, delay(PRESS_MS)]);
    landed = true;
  };
  const windowOf = (scene: Scene) => {
    const { pid, windowId, windowFrame } = scene.snapshot;
    if (!windowId || !windowFrame) throw new Error('there is no window to work in');
    return { pid, windowId, frame: windowFrame };
  };
  const hands: Hands = {
    click: (scene, at, control, side, count) =>
      control
        ? press(helper().act!(scene.snapshot, { kind: 'click', ref: control.ref, clickCount: count, mouseButton: side }))
        : helper().clickAt!(windowOf(scene), at, side, count),
    focus: async (scene, control) => void (await helper().act!(scene.snapshot, { kind: 'focus', ref: control.ref }).catch((error: unknown) => {
      if (stopped(error)) throw error;
      return helper().act!(scene.snapshot, { kind: 'click', ref: control.ref });
    })),
    async fill(scene, control, at, text) {
      if (!control.focused) await hands.focus(scene, control, at);
      try {
        await helper().act!(scene.snapshot, { kind: 'fill', ref: control.ref, text });
      } catch (error) {
        if (stopped(error)) throw error;
        await hands.key(scene, 'ctrl+a');
        await helper().type!(scene.snapshot, text, new AbortController().signal);
      }
    },
    type: (scene, text, signal) => helper().type!(scene.snapshot, text, signal),
    key: async (scene, chord) => void (await helper().act!(scene.snapshot, { kind: 'press', key: chord })),
    async scroll(scene, _at, control, direction, pages) {
      if (control) await helper().act!(scene.snapshot, { kind: 'scroll', ref: control.ref, direction, pages });
      else await hands.key(scene, { up: 'pageup', down: 'pagedown', left: 'left', right: 'right' }[direction]);
    },
    async drag(scene, places, ms) {
      for (let i = 1; i < places.length; i++) await helper().dragBetween!(windowOf(scene), places[i - 1]!, places[i]!, ms / (places.length - 1));
    },
    failed: () => {
      const error = late;
      late = null;
      return error;
    },
  };
  return hands;
}