import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LiveHeard, LiveMark, LiveRect, LiveState } from '@stella/contracts/desktop/live-control';
import type { ListWindowsPayload, SnapshotDocument } from '@stella/node-shared/computer-use/mac-ax';
import { createBrain, TooMuch, formOf, type Answer, type Complete, type Message, type ModelUse } from './brain.js';
import type { Command, Point, Target } from './commands.js';
import { FireworksError } from './fireworks.js';
import { realHands, windowHands, type Hands } from './hands.js';
import { clickAt, personDone } from './keys.js';
import { screen } from '../../../host/platform/index.ts';
import { LiveHelperError, openHelper, type LiveHelper } from './helper.js';
import type { LiveTrace } from './trace.js';
import { WIPE, agrees, asksToClear, gaveWord, keepsSecrets, kindOf, needsWord, offLimits, repeats } from './risk.js';
import { insideCanvas, paintChoice, paintSurface, selected } from './windows/paint.js';
import { addPopup, readScene, type Control, type Scene } from './scene.js';
import { defaultBrowser, lendClipboard, programOf, quitApp, unseen } from './apps.js';
import { run, weigh as weighScript } from './shell.js';
import { openSight, samePlace, sameShot, type ScreenWindow, type Shot, type Sight, type Under } from './sight.js';

export type LiveSessionOptions = {
  changed: (state: LiveState) => void;
  /** The model for this session, chosen as it opens. */
  complete: () => Complete;
  consented: () => boolean;
  consent: () => void;
  /** Where Stella's pointer comes from and goes home to: the orb, in screen points. */
  home: () => { x: number; y: number };
  /** Test copies only: the apps there are, by name with commas between. Nothing else on somebody's screen is seen or touched. */
  only?: string;
  trace?: LiveTrace;
  /** Test copies only: a folder that keeps the pictures the log speaks of. */
  pictures?: () => string | null;
  logging?: () => boolean | null;
  /** Gives the keyboard back to the app in front, if Stella's own field has it. */
  yieldKeys?: () => void;
  /** Puts the keyboard in Stella's main window, for work in it. True when it wasn't there. */
  toStella?: () => boolean;
};

/** `listMs`: how long the app took to say what it shows. */
type Seen = { scene: Scene; shot: Shot | null; at: number; listMs?: number };
/** Whether the app being worked on shows the same thing, pop-ups included. What else is on screen changes on its own. */
const sameView = (a: Seen, b: Seen) => {
  if (a.scene.stamp !== b.scene.stamp) return false;
  if (!a.shot || !b.shot) return true;
  const places = [a, b].flatMap(({ scene, shot }) => shot!.windows.filter((w) => w.pid === scene.snapshot.pid).map((w) => w.frame));
  return sameShot(a.shot, b.shot, places.length ? places : null);
};
const inFront = (shot: Shot, window: ScreenWindow, other: number | null | undefined) =>
  shot.windows.findIndex((w) => w.windowId === window.windowId) < shot.windows.findIndex((w) => w.windowId === other);
/** For what they say with a task open: it is answered at once, and the task goes on in the next request. */
const ASIDE = '(The task is paused. One line only. Choose: resume <brief acknowledgement> to KEEP WORKING, including following a correction or a new target. say <answer> to STAY STOPPED, including when told to wait. ask <question> to WAIT for their choice. ignore if it was not for you. done if finished. Never resume if they want you to wait, or you need an answer.)';
const ASIDE_VERBS = new Set<string>(['title', 'say', 'ask', 'done', 'ignore', 'bye']);

/** A step taken while the person was still talking, the words it was taken for, and when. */
type Step = { line: string; text: string; at: number };
type Ahead = {
  text: string;
  seen: Seen;
  abort: AbortController;
  /** What was asked, as it was sent. */
  step: Message;
  /** The answer from its first line, as often as it is asked for. */
  answer: () => Answer;
  /** The words so far are a whole request, not just a pause for breath. */
  sure: boolean;
  /** The answer knows of the step that was taken for the shorter sentence this one grew out of. */
  told: boolean;
  /** The step already taken from this very answer. */
  ran: Step | null;
  running: Promise<void> | null;
  /** The turn was handed over: it carries on from here itself. */
  taken: boolean;
};

/** How often each step was taken, and the latest in order: "click Go (2 times), type Rose (1 time); in order: click Go, click Go, type Rose". */
const tally = (steps: string[]): string => {
  const times = new Map<string, number>();
  for (const step of steps) times.set(step, (times.get(step) ?? 0) + 1);
  const counts = [...times].slice(-12).map(([step, n]) => `${step} (${n} ${n === 1 ? 'time' : 'times'})`);
  return steps.length ? `${counts.join(', ')}; ${steps.length > 6 ? 'the latest, ' : ''}in order: ${steps.slice(-6).join(', ')}` : 'nothing';
};
type ListedWindow = ListWindowsPayload['windows'][number];

const MAC = process.platform === 'darwin';
const MAX_STEPS = 240;
const MAX_STILL = 5;
/** How far from where she aimed, in points, a control may be the one she meant. */
const NEARBY = 28;
/** Presses that got nowhere before she stops and asks. */
const MAX_TRIES = 4;
/** How long a pasted picture stays on the clipboard before theirs is back. */
const PASTED_MS = 1_200;
/** Characters typed between two checks that the same app still has the keyboard. */
const TYPE_PART = 60;
const FRESH_MS = 600;
const REFRESH_MS = 500;
/** Words that follow the last ones this closely belong to the same request. */
const SAME_BREATH_MS = 1_500;
/** Stella's own windows belong to the app that started this process, not to this process. */
const own = (pid: number) => pid === process.pid || pid === process.ppid;
/** Her orb, her words and her field float over everything. Stella's main window is an app window like any other. */
const floats = (w: { pid: number; layer: number }) => own(w.pid) && w.layer !== 0;
const BROWSERS = /^(?:Google Chrome|Safari|Arc|Firefox|Brave Browser|Microsoft Edge|Opera|Vivaldi|Dia|Zen|Comet|Chromium|Orion)/u;
const ANY_BROWSER = /^(?:the |my |a |web |current |default )*(?:web )?browser$/iu;
const SETTLE_MS = 420;
/** Most apps have begun to change by now. */
const FIRST_CHANGE_MS = 160;
/** Decisions dropped in a row because the app moved on: past this, something on screen never stops moving. */
const MAX_AGAIN = 6;
/** Once something changes, how long it may keep moving before it is taken as it is. */
const STILL_MS = 600;
/** While watching for something, a screen that hasn't changed is looked at again here and sent only this often. */
const QUIET_MS = 60_000;
const WATCH_MS = 60 * 60_000;
/** How long the screen must hold still to count as settled: this once it has changed, twice as long when nothing was seen to change. */
const SETTLED_MS = 350;
const POLL_MS = 100;
/** Thinking for longer than this is said on screen: nothing else moves meanwhile, and it looks as if she had stopped. */
const LONG_THOUGHT_MS = 8_000;
/** The most it is ever asked to hold still, for a wait that keeps ending too soon. */
const MOST_SETTLED_MS = 2_800;
const IDLE_CLOSE_MS = 30 * 60_000;

const OFF: LiveState = {
  revision: 0,
  status: 'off',
  session: 0,
  title: null,
  app: '',
  reply: null,
  cursor: null,
  home: { x: 0, y: 0 },
  marks: [],
  ink: { color: null, large: false },
  mic: true,
  muted: false,
  field: false,
  needsConsent: false,
  logging: null,
  problem: null,
  timing: { respondMs: null, actMs: null },
};

const STOP = /^(?:(?:stella|hey stella|ok|okay|please|no)[, ]+)*(?:stop|stop it|stop that|stop now|stop stop|pause|cancel|cancel that|never ?mind|hold on|wait|wait wait)[.!… ]*$/iu;
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const middle = (r: LiveRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const isSeen = (at: Target): at is Point & { seen: string } => 'seen' in at;
const wordsOf = (text: string) => plain(text).split(' ').filter((word) => (word.length > 2 || /\d/u.test(word)) && !/^(?:the|and|icon|button|with|that|this|its|left|right|top|bottom|corner|small|menu|tab)$/u.test(word));
/** A name without what kind of thing it is: "the Go button" and "Go" are one. */
const nameOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/\b(?:the|an?|button|icon|menu item|menu|tab|link|field|checkbox|switch|tool)\b/gu, ' ')
    .replace(/[^\p{L}\p{N}+-]+/gu, ' ')
    .trim();
/** Whether two names could be for one thing: "the pen tool" and "Draw with Pen". */
const akin = (a: string, b: string) => {
  if (nameOf(a) && nameOf(a) === nameOf(b)) return true;
  const other = wordsOf(b);
  return wordsOf(a).some((word) => other.some((one) => one.startsWith(word.slice(0, 5)) || word.startsWith(one.slice(0, 5))));
};
/** A line that does something in an app. */
const STEP = /^(?:click|double|right|type|add|key|scroll|drag|open|quit|menu|run|picture)\b/iu;
const isControl = (at: Target): at is { control: number } => 'control' in at;

/** A stream that can be read from its start after it began. */
function replay<T>(source: AsyncIterable<T>): () => AsyncIterable<T> {
  const got: T[] = [];
  let over = false;
  let failure: unknown;
  const waiting: Array<() => void> = [];
  const wake = () => waiting.splice(0).forEach((resolve) => resolve());
  void (async () => {
    try {
      for await (const item of source) {
        got.push(item);
        wake();
      }
    } catch (error) {
      failure = error;
    } finally {
      over = true;
      wake();
    }
  })();
  return async function* () {
    for (let i = 0; ; i++) {
      while (i >= got.length) {
        if (failure) throw failure;
        if (over) return;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      yield got[i]!;
    }
  };
}

export function createLiveSession(options: LiveSessionOptions) {
  let state: LiveState = OFF;
  let eyes: LiveHelper | null = null;
  /** The whole screen (Mac). Windows still takes its pictures and works its controls through helpers. */
  let sight: Sight | null = null;
  let lens: LiveHelper | null = null;
  let worker: LiveHelper | null = null;
  let hands: Hands | null = null;
  let brain: ReturnType<typeof createBrain> | null = null;
  let life = new AbortController();
  /** Aborted by "stop", then a new one for what comes after it. */
  let halting = new AbortController();
  const untilStop = () => AbortSignal.any([life.signal, halting.signal]);
  let inbox: LiveHeard[] = [];
  let working: Promise<void> | null = null;
  let thinking: AbortController | null = null;
  /** The person called it off: the task under way ends with the action it is in the middle of. */
  let halted = false;
  let ahead: Ahead | null = null;
  let stepped: Step | null = null;
  /** That step, if what they are saying now goes on from the words it was taken for. */
  const steppedFor = (text: string): Step | null => (stepped && plain(text).startsWith(plain(stepped.text)) ? stepped : null);
  let seen: Seen | null = null;
  let looking: Promise<Seen> | null = null;
  let target: { pid: number; since: number; at: number } | null = null;
  let heardAt = 0;
  let lastSaid = '';
  // Keep the exact bytes of quoted text out of the model's transcription path. The planner decides
  // whether to insert a value, and where; it can refer to it without spelling it back to us.
  let literals: string[] = [];
  const quoteNote = (words: string) => {
    const values = [...words.matchAll(/"([^"\r\n]+)"|“([^”\r\n]+)”/gu)].map((match) => match[1] ?? match[2]!);
    if (!values.length) return '';
    const refs = values.map((value) => {
      let index = literals.indexOf(value);
      if (index < 0) index = literals.push(value) - 1;
      return `{{q${index + 1}}} = ${JSON.stringify(value)}`;
    });
    return `\nWhen entering quoted text, use these references in add or type instead of retyping it. Exact text, spaces and punctuation included: ${refs.join(', ')}`;
  };
  /** Kinds of final action the person was just asked about, and those they agreed to. An agreement is good for one. */
  let asked = new Set<string>();
  let granted = new Set<string>();
  /** When the last question was on screen, and when the person's last words ended. */
  let askedAt = 0;
  /** Not even a speculative first press until they answer a question on screen. */
  let waitingForReply = '';
  let saidUntil = 0;
  /** What the person's latest words were already used for. */
  let spent = new Set<string>();
  let markIds = 0;
  let replyIds = 0;
  /** The colour in use was asked for one drawing, not for everything Stella writes. */
  let inkSpent = false;
  let idle: ReturnType<typeof setTimeout> | null = null;

  const emit = (patch: Partial<LiveState>) => {
    if (options.trace) {
      if (patch.timing && (patch.timing.respondMs !== null || patch.timing.actMs !== null)) options.trace({ what: 'timing', ...patch.timing });
      if (patch.problem) options.trace({ what: 'problem', problem: patch.problem });
    }
    state = { ...state, ...patch, revision: state.revision + 1 };
    options.changed(state);
  };
  const live = () => state.status !== 'off' && !life.signal.aborted;

  const opened = (one: LiveHelper | null, name: 'hands' | 'eyes' | 'lens'): LiveHelper => {
    if (one?.alive()) return one;
    void one?.close();
    return openHelper(name);
  };
  const reader = () => (eyes = opened(eyes, 'eyes'));
  const body = (): Hands => (hands ??= MAC ? realHands(untilStop, receiver) : windowHands(() => {
    // One action can take several requests, and a stop can fall between two of them.
    goOn();
    return (worker = opened(worker, 'hands'));
  }));

  const eye = (): Sight => {
    if (!sight?.alive()) sight = openSight();
    return sight;
  };
  /**
   * The app windows on screen, front to back, as they are drawn. On the Mac that is what the screen itself says: the
   * system's list of running apps can have lost one that is in plain sight, and an app missing here is one she can't
   * see, that seems to be behind the next, and that opens again each time she is asked for it.
   */
  async function windowsOpen(everywhere = false): Promise<ListedWindow[]> {
    if (!MAC) return (await reader().windows()).windows;
    let front = 0;
    return (await eye().windows(everywhere)).flatMap((w) => {
      const program = w.layer === 0 && w.frame.width > 60 && w.frame.height > 40 ? programOf(w.pid) : null;
      if (!program && !(own(w.pid) && w.layer === 0)) return [];
      front ||= w.windowId;
      return [{ appName: own(w.pid) ? 'Stella' : w.owner, bundleId: program?.bundleId, pid: w.pid, windowId: w.windowId, title: w.title, frame: w.frame, isActive: w.windowId === front }];
    });
  }
  /** Until its window is the one in front. */
  async function comesUp(pid: number, ms: number): Promise<ListedWindow | null> {
    const until = performance.now() + ms;
    while (performance.now() < until) {
      const front = (await windowsOpen())[0];
      if (front?.pid === pid) return front;
      await delay(60, undefined, { signal: life.signal });
    }
    return null;
  }

  /** An empty place in the top edge of a window, where a press only brings it forward. */
  async function bareTop({ windowId, frame }: ListedWindow, tried: Set<string>): Promise<{ x: number; y: number } | null> {
    if (!frame) return null;
    const now = (await eye().windows()).filter((w) => w.layer === 0 || w.frame.height < 900);
    let tries = 0;
    for (const y of [8, 16, 24]) {
      for (let x = frame.width - 60; x > 90 && tries < 14; x -= Math.max(48, frame.width / 12)) {
        const at = { x: frame.x + x, y: frame.y + y };
        const { bounds } = screen.getDisplayNearestPoint(at);
        const shows = at.x > bounds.x + 4 && at.x < bounds.x + bounds.width - 4 && at.y > bounds.y + 4 && at.y < bounds.y + bounds.height - 4;
        if (!shows || tried.has(`${x},${y}`) || windowUnder(null, at, now)?.windowId !== windowId) continue;
        tried.add(`${x},${y}`);
        tries++;
        if (!(await eye().under(at)).some((part) => part.away === 0)) return at;
      }
    }
    return null;
  }
  /**
   * Brings a window of a running app to the front. An app the system has lost track of can't be made the active one by
   * anything but a press on it, and its window only rises to just behind the front one: what covers it is put away for
   * that moment and comes back behind it.
   */
  async function bring(pid: number, windowId: number | null): Promise<ListedWindow | null> {
    await eye().raise(pid, windowId);
    let up = await comesUp(pid, 400);
    const its = async () => {
      const theirs = (await windowsOpen()).filter((w) => w.pid === pid);
      return theirs.find((w) => w.windowId === windowId) ?? theirs[0] ?? null;
    };
    let window = up ?? (await its());
    if (!up && window) {
      await eye().raise(pid, window.windowId ?? null);
      up = await comesUp(pid, 500);
    }
    if (up || !window || own(pid)) return up;
    const covers: number[] = [];
    const tried = new Set<string>();
    try {
      for (let turn = 0; turn < 4 && window; turn++) {
        const at = await bareTop(window, tried);
        if (at) {
          await personDone(life.signal);
          acting();
          await clickAt(at, 'left', 1, life.signal);
          if (await comesUp(pid, 500)) break;
        }
        const front = (await windowsOpen())[0];
        if (!front || front.pid === pid || own(front.pid)) break;
        covers.push(front.pid);
        await eye().hide(front.pid, true);
        await delay(200, undefined, { signal: life.signal });
        await eye().raise(pid, window.windowId ?? null);
        window = await its();
      }
    } finally {
      for (const one of covers.reverse()) await eye().hide(one, false);
    }
    return comesUp(pid, 400);
  }
  /** The app keys must be handed to by name, when the one in front isn't the one the system gives them to. */
  async function receiver(): Promise<number | null> {
    const now = await eye().windows();
    if (now.some((w) => w.owner === 'Spotlight' && w.frame.width > 300)) return null;
    const front = now.find((w) => w.layer === 0 && w.frame.width > 60 && w.frame.height > 40);
    if (!front || own(front.pid)) return null;
    return (await eye().keyboard(front.windowId)) === false ? front.pid : null;
  }

  /** A still of the display a window is on. An answer without one beats no answer, so nothing here ever fails. */
  async function photograph(window: ListedWindow | null, all: ListedWindow[]): Promise<Shot | null> {
    if (MAC) {
      eye();
      shownOnly = options.only ? all.filter((w) => allowed(w.appName)).map((w) => w.pid) : null;
      return eye().shoot(window && middle(window.frame), shownOnly).catch(() => null);
    }
    if (!window) return null;
    lens = opened(lens, 'lens');
    const started = performance.now();
    const data = await lens.picture!(window.pid).catch(() => undefined);
    if (!data) return null;
    return { ...data, area: window.frame, width: 0, height: 0, tile: 0, kB: Math.round((data.picture.length * 0.75) / 1024), ms: Math.round(performance.now() - started), windows: [] };
  }

  let menusOf = { pid: 0, names: [] as string[] };
  /** The screen as it is now: a picture of all of it, and what the app in front says about its own controls. */
  async function look(): Promise<Seen> {
    pressedIn = null;
    const eyes = reader();
    const windows = await windowsOpen();
    // Stella has windows that lie over everything and can hold the keyboard: the one to work is named, not guessed from that. On Windows they aren't listed.
    const stellas = (w: ListedWindow) => MAC && (own(w.pid) || /^com\.stella\./iu.test(w.bundleId ?? ''));
    const open = windows.filter((w) => (own(w.pid) || w.bundleId) && allowed(w.appName) && w.frame.width > 60 && w.frame.height > 40);
    barred = new Set(windows.filter((w) => w.bundleId && offLimits(w.bundleId, w.appName)).map((w) => w.pid));
    const front = open.find((w) => w.isActive);
    // What was in front before may still be for a moment after opening another app; later than that, they went back to it.
    if (target && front && front.pid !== target.pid && (front.pid !== target.since || performance.now() - target.at > 2_600)) target = null;
    const window = (target && open.find((w) => w.pid === target!.pid)) ?? front ?? open.find((w) => !offLimits(w.bundleId ?? '', w.appName));
    if (!window) return { scene: nothing('No app window is on this desktop. The picture is still the whole screen: the Dock and the menu bar can be pressed in it, and open <app> brings one that is on another desktop.'), shot: await photograph(null, open), at: performance.now() };
    const taken = photograph(window, open);
    const asked = performance.now();
    if (offLimits(window.bundleId ?? '', window.appName)) return { scene: nothing(`${window.appName} is in front. It keeps passwords or decides who gets in, so you can't work it: tell them so.${MAC ? ` If they want it closed, quit ${window.appName} does that.` : ''}`), shot: await taken, at: performance.now() };
    if (MAC && window.pid !== menusOf.pid) menusOf = { pid: window.pid, names: ((await sight?.menu(window.pid, [], false).catch(() => null))?.choices ?? []).slice(0, 14) };
    const others = [...new Set(open.filter((w) => w.pid !== window.pid && !offLimits(w.bundleId ?? '', w.appName)).map((w) => w.appName))].slice(0, 12);
    // The helper finds apps in the system's list. One missing there would only cost its whole wait.
    const lost = MAC && !own(window.pid) && programOf(window.pid)?.known === false;
    const scene = await (lost ? Promise.reject(new Error('not in the list of running apps')) : eyes.snapshot(window.pid, stellas(window) ? window.windowId : undefined).then(readScene)).catch(async (error: unknown) => {
      if (!MAC) throw error;
      // The app is there for them to see, so it is there for her: read from its window itself.
      const plainly = nothing(`APP ${window.appName} · window "${window.title ?? ''}"`);
      Object.assign(plainly, { app: window.appName, title: window.title ?? '', snapshot: { pid: window.pid, windowId: window.windowId, windowFrame: window.frame, nodes: [], warnings: [] } as unknown as SnapshotDocument });
      addPopup(plainly, await eye().controls(window.pid, window.windowId), 'CONTROLS');
      return plainly;
    });
    const listMs = Math.round(performance.now() - asked);
    const shot = await taken;
    // Pop-ups, menus and sheets are windows of their own, in front of the one that was read.
    const popups = scene.snapshot.surfaces ? [] : (shot?.windows ?? []).filter((w) => w.pid === window.pid && w.windowId !== scene.snapshot.windowId && w.frame.width > 60 && w.frame.height > 40 && (w.layer > 0 || inFront(shot!, w, scene.snapshot.windowId)));
    for (const popup of popups.slice(0, 2)) addPopup(scene, (await sight?.inside(middle(popup.frame)).catch(() => [])) ?? []);
    if (shot?.area.height && shot.area.width) {
      // Commands use a square coordinate space even on a wide or portrait display.
      scene.text += `\nSCALE In the picture a square 100 across is ${Math.round((100 * shot.area.width) / shot.area.height)} down.`;
    }
    if (menusOf.names.length) scene.text += `\nMENUS ${menusOf.names.join(', ')}`;
    if (others.length) scene.text += `\nALSO OPEN ${others.join(', ')}`;
    const closed = [...new Set(open.filter((w) => w.pid !== window.pid && offLimits(w.bundleId ?? '', w.appName)).map((w) => w.appName))].slice(0, 6);
    if (closed.length) scene.text += `\nOPEN BUT NOT FOR YOU TO WORK ${closed.join(', ')} ${MAC ? ' (quit <app name> still works)' : ''}`;
    return { scene, shot, at: performance.now(), listMs };
  }

  const nothing = (text: string): Scene => ({ snapshot: { pid: 0, nodes: [], warnings: [] } as unknown as SnapshotDocument, app: '', title: '', text, controls: [], thin: false, stamp: text });

  const see = (): Promise<Seen> => {
    const next = (looking ?? Promise.resolve(null)).then(look, look);
    looking = next;
    void next.then(
      (value) => {
        seen = value;
        if (live() && value.scene.app !== state.app) emit({ app: value.scene.app });
      },
      () => undefined,
    ).finally(() => {
      if (looking === next) looking = null;
    });
    return next;
  };
  const current = async (): Promise<Seen> => {
    if (looking) return looking;
    if (seen && performance.now() - seen.at < FRESH_MS) return seen;
    return see();
  };
  /** Notes each picture that leaves this computer: when it was taken, how big it is and whose windows are in it. */
  const used = (why: string) => (use: ModelUse) => options.trace?.({ what: 'model', why, ...use });
  const sent = (why: string, { shot, at, scene, listMs }: Seen) =>
    options.trace?.({
      what: 'picture',
      why,
      sent: !!shot,
      app: scene.app,
      listMs: listMs ?? null,
      ...(shot ? { size: `${shot.width}x${shot.height}`, kB: shot.kB, takenInMs: shot.ms, ageMs: Math.round(performance.now() - at), shows: [...new Set(shot.windows.filter((w) => w.layer === 0).map((w) => w.owner))].slice(0, 12) } : {}),
      ...(options.pictures?.() && shot ? { file: keepPicture(options.pictures()!, shot.picture, scene.text) } : {}),
    });

  // ---- Pointer ----

  /** How long until her pointer is nearly at a place. */
  const travel = (to: { x: number; y: number }) => {
    const from = state.cursor ?? options.home();
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    return distance < 2 ? 0 : Math.max(0, Math.round(Math.min(230, 110 + distance * 0.14)) - 90);
  };

  /** Glides Stella's pointer there and resolves just before it lands, so the action and the arrival read as one. */
  async function glide(to: { x: number; y: number }, press: boolean) {
    const from = state.cursor ?? options.home();
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const ms = distance < 2 ? 0 : Math.round(Math.min(230, 110 + distance * 0.14));
    emit({ cursor: { x: Math.round(to.x), y: Math.round(to.y), ms, press: state.cursor?.press ?? 0 } });
    if (ms > 90) await delay(ms - 90, undefined, { signal: life.signal });
    if (press) emit({ cursor: { ...state.cursor!, press: state.cursor!.press + 1 } });
  }

  // ---- Carrying out ----

  const controlAt = (scene: Scene, at: Target): Control | null => (isControl(at) ? (scene.controls[at.control - 1] ?? null) : null);
  const spot = ({ scene, shot }: Seen, at: Target): { x: number; y: number } | null => {
    if (isControl(at)) {
      const control = scene.controls[at.control - 1];
      if (!control) return null;
      const c = middle(control.frame);
      const area = scene.snapshot.windowFrame;
      if (control.editable) c.x = control.frame.x + Math.min(28, control.frame.width / 2);
      return area ? { x: Math.min(Math.max(c.x, area.x + 4), area.x + area.width - 4), y: Math.min(Math.max(c.y, area.y + 4), area.y + area.height - 4) } : c;
    }
    return place(shot, at);
  };
  const place = (shot: Shot | null, at: Point) => (shot ? { x: shot.area.x + (at.x / 1000) * shot.area.width, y: shot.area.y + (at.y / 1000) * shot.area.height } : null);
  /** What is under a point, for judging what clicking there would do. */
  const under = (scene: Scene, p: { x: number; y: number }): Control | null =>
    scene.controls
      .filter(({ frame: f }) => p.x >= f.x && p.x <= f.x + f.width && p.y >= f.y && p.y <= f.y + f.height)
      .sort((a, b) => a.frame.width * a.frame.height - b.frame.width * b.frame.height)[0] ?? null;

  /** The controls at a point and the ones close by, nearest and smallest first: what `under` says on the Mac, from what the window itself says. */
  const near = (scene: Scene, p: { x: number; y: number }): Under[] =>
    scene.controls
      .map(({ role, label, frame }) => ({ role, label, frame, away: Math.round(Math.hypot(Math.max(frame.x - p.x, 0, p.x - frame.x - frame.width), Math.max(frame.y - p.y, 0, p.y - frame.y - frame.height))) }))
      .filter(({ away }) => away <= NEARBY)
      .sort((a, b) => a.away - b.away || a.frame.width * a.frame.height - b.frame.width * b.frame.height);

  /** "Stop" can come while her pointer is on its way: nothing lands after it. */
  const goOn = () => {
    life.signal.throwIfAborted();
    if (halted) throw new DOMException('Told to stop', 'AbortError');
  };
  const acting = () => {
    goOn();
    options.yieldKeys?.();
    if (state.timing.actMs === null && heardAt) emit({ timing: { ...state.timing, actMs: Date.now() - heardAt } });
  };
  /** The window a press would really land in. */
  const windowUnder = (shot: Shot | null, at: { x: number; y: number }, windows = shot?.windows) =>
    windows?.find(({ layer, pid, frame: f }) => layer >= 0 && layer < 1_000 && !floats({ pid, layer }) && !(layer > 0 && !!shot && f.width >= shot.area.width && f.height >= shot.area.height * 0.9) && at.x >= f.x && at.x < f.x + f.width && at.y >= f.y && at.y < f.y + f.height) ?? null;
  /**
   * Why these places are not in the app being worked on, going by what is on screen this instant. The first press into
   * another app brings that one forward, and every key after it would go there.
   */
  async function strays({ scene, shot }: Seen, places: { x: number; y: number }[], windows?: ScreenWindow[]): Promise<string | null> {
    if (!MAC || !shot || !scene.snapshot.pid) return null;
    const now = windows ?? (await sight?.windows()) ?? [];
    if (!now.length) return 'not done: the windows on screen could not be read';
    for (const at of places) {
      const over = windowUnder(shot, at, now);
      if (over && (over.layer > 0 || over.pid === scene.snapshot.pid)) continue;
      const f = scene.snapshot.windowFrame;
      if (f && at.x >= f.x && at.x < f.x + f.width && at.y >= f.y && at.y < f.y + f.height) return `not done: ${over?.owner ?? 'something'} covers that place. "open ${scene.app}" brings it forward`;
      const grid = (value: number, from: number, size: number) => Math.min(1000, Math.max(0, Math.round(((value - from) / size) * 1000)));
      const reach = f ? ` It reaches from ${grid(f.x, shot.area.x, shot.area.width)},${grid(f.y, shot.area.y, shot.area.height)} to ${grid(f.x + f.width, shot.area.x, shot.area.width)},${grid(f.y + f.height, shot.area.y, shot.area.height)}: keep every place inside that.${f.x < shot.area.x - 40 || f.y + f.height > shot.area.y + shot.area.height + 40 || f.x + f.width > shot.area.x + shot.area.width + 40 ? ' Part of the window is off the screen: menu Window > Center brings it back.' : ''}` : '';
      return `not done: a place is outside ${scene.app}'s window.${reach}`;
    }
    return null;
  }
  /** The other app her last press landed in, until she looks again. */
  let pressedIn: { pid: number; secret: boolean } | null = null;
  /** Why keys would not reach the app being worked on. */
  async function keysAstray({ scene }: Seen): Promise<string | null> {
    if (!MAC) return null;
    const front = (await sight?.windows())?.find((w) => w.layer === 0 && w.frame.width > 60 && w.frame.height > 40);
    if (front && (barred.has(front.pid) || keepsSecrets(front.owner))) return closed(front.owner);
    // She has just pressed in another app's window: that is where they go now.
    if (pressedIn && front?.pid === pressedIn.pid) return pressedIn.secret ? 'not done: that field is private; the person fills it in themselves' : null;
    if (!scene.snapshot.pid) return options.only ? 'no app is in front' : null;
    return front?.pid === scene.snapshot.pid ? null : `not done: ${front?.owner ?? 'another app'} is in front, so the keys would go there. "open ${scene.app}" brings it forward`;
  }
  /** Keys go to the app in front, so the one being worked on is brought there first, whatever covers it. */
  async function forward(view: Seen): Promise<string | null> {
    const astray = await keysAstray(view);
    if (!astray || !MAC || !view.scene.snapshot.pid || !view.scene.app) return astray;
    // They went to another app since she looked: what is in front of them is what she works on, never the one before.
    if (pressedIn || target?.pid !== view.scene.snapshot.pid) return GONE;
    acting();
    await bring(view.scene.snapshot.pid, view.scene.snapshot.windowId ?? null);
    if (own(view.scene.snapshot.pid)) options.toStella?.();
    const until = performance.now() + 1_500;
    while (performance.now() < until) {
      await delay(60, undefined, { signal: life.signal });
      if (!(await keysAstray(view))) return null;
    }
    return astray;
  }
  /**
   * What to do about something that isn't where it seemed to be: which menus there are to look in.
   */
  function elsewhere(scene: Scene): string {
    const named = scene.controls.flatMap((c, i) => (c.label ? [{ n: i + 1, control: c, label: c.label.slice(0, 40), menu: /MenuButton|PopUpButton/u.test(c.role) }] : []));
    const menus = named.filter((c) => c.menu).slice(0, 8);
    return `It may be inside a menu or panel you have not opened${menus.length ? `, such as ${menus.map((c) => `${c.n} "${c.label}"`).join(', ')}` : ''}. Look there, or ask.`;
  }
  /** Steps undone since she last looked. */
  let undone = { seen: null as Seen | null, steps: 0 };
  /** Select All was the last thing done: the next Delete takes everything. */
  let allSelected = false;
  const mark = (next: LiveMark) => emit({ marks: [...state.marks.filter((m) => m.id !== next.id), next].slice(-60) });

  /** An arrow or an outline is about the screen as it was; what is kept in view (scores, lists) stays. */
  const lasting = () => (state.marks.some((m) => m.kind === 'point' || m.kind === 'box') ? state.marks.filter((m) => m.kind !== 'point' && m.kind !== 'box') : state.marks);

  const held = (scene: Scene, control: Pick<Control, 'label' | 'editable'> | null, key: string | null): string | null => {
    const what = needsWord(scene, control, key);
    if (!what) return null;
    const kind = kindOf(what) ?? what;
    if (spent.has(kind) && !repeats(kind)) return `not done: you already did "${what}" once for what they said. If the screen doesn't show it worked, tell them and ask before trying again.`;
    if (granted.has(kind) || gaveWord(lastSaid, what)) {
      if (!repeats(kind)) granted.delete(kind);
      spent.add(kind);
      return null;
    }
    asked.add(kind);
    askedAt = Date.now();
    return `not done: "${what}" can't be undone or reaches other people. Ask them first, naming exactly what will happen.`;
  };

  /** The processes of apps Stella never works. */
  let barred = new Set<number>();

  /** One answer can go through several fields: where the keyboard is moves on with each of them, not with the next look. */
  const nowIn = (scene: Scene, control: Control | null) => {
    for (const one of scene.controls) one.focused = one === control;
  };

  /** What a press was aimed at is not there any more. */
  const GONE = 'gone';
  /** Another app has come over the place: there the name of a part proves nothing. */
  let windowGone = false;
  const gone = (why: string) => {
    options.trace?.({ what: 'place changed', why });
    return GONE;
  };
  /** Controls that took a press from their app and did nothing: the next one is a real click. */
  const deaf = new Set<string>();
  const nameFor = (scene: Scene, control: Control) => `${scene.snapshot.pid} ${control.role} ${control.label}`;
  const direct = (scene: Scene, control: Control | null, command: { verb: string }): control is Control =>
    MAC && command.verb !== 'double' && !!control?.ref && !control.editable && control.actions.includes(command.verb === 'right' ? 'AXShowMenu' : 'AXPress') && !deaf.has(nameFor(scene, control));
  /** Works a control through its app, by what it is. False when that way is closed and only the pointer is left. */
  async function pressed(scene: Scene, control: Control, right: boolean): Promise<boolean> {
    try {
      await reader().act!(scene.snapshot, right ? { kind: 'secondary_action', ref: control.ref, name: 'AXShowMenu' } : { kind: 'click', ref: control.ref });
      return true;
    } catch (error) {
      if (!(error instanceof LiveHelperError)) throw error;
      options.trace?.({ what: 'not pressed by name', control: control.label.slice(0, 60), error: error.message.slice(0, 160) });
      // Sent, but the app never answered: pressing again could do it twice. The next look tells.
      return /did not confirm/iu.test(error.message);
    }
  }
  /** Compares the spot with the still she decided on, the instant before the press. */
  async function sameSpot({ scene, shot }: Seen, at: { x: number; y: number }, control: Control | null, pointer: LiveState['cursor']): Promise<boolean> {
    if (!shot) return true;
    if (!MAC) {
      // A control is pressed by what it is, wherever it went. A place picked by eye is only right while the picture is.
      if (control || !lens?.alive()) return true;
      const now = await lens.picture!(scene.snapshot.pid).catch(() => undefined);
      if (shot.canvas && scene.paint && insideCanvas(scene.paint.rect, at)) return now?.canvas === shot.canvas;
      return !now || samePlace(shot, now, { x: at.x - 32, y: at.y - 16, width: 64, height: 32 });
    }
    if (!sight) return true;
    // Her own pointer was resting there in the still, so the picture can't tell. The app can: a button may have moved on after the last press.
    if (pointer && Math.hypot(pointer.x - at.x, pointer.y - at.y) < 48) {
      if (!control?.label || !/Button|MenuItem|Link|CheckBox|Tab$/u.test(control.role)) return true;
      const part = (await sight.under(at)).find(({ away }) => away === 0);
      return !!part && (!part.label || akin(part.label, control.label));
    }
    const width = Math.min(120, control?.frame.width ?? 64);
    const height = Math.min(40, control?.frame.height ?? 32);
    return (await sight.still(shot, { x: at.x - width / 2, y: at.y - height / 2, width, height }, shownOnly)) !== false;
  }
  /**
   * What a press would land in, read once the pointer has arrived: a window that came to lie there since the look she
   * decided on sends her back for another look. `anywhere` is for something she named in another app's window.
   */
  async function landing(view: Seen, places: { x: number; y: number }[], anywhere = false): Promise<string | null> {
    const { shot } = view;
    if (!MAC || !shot || !sight) return null;
    windowGone = false;
    const now = await sight.windows();
    if (!now.length) return 'not done: the windows on screen could not be read';
    const mine = view.scene.snapshot.windowFrame;
    for (const at of places) {
      const over = windowUnder(shot, at, now);
      const within = !!mine && at.x >= mine.x && at.x < mine.x + mine.width && at.y >= mine.y && at.y < mine.y + mine.height;
      if (!anywhere && !within && over?.layer === 0 && over.pid !== view.scene.snapshot.pid) return strays(view, places, now);
      if (!anywhere && within && over?.layer === 0 && over.pid !== view.scene.snapshot.pid) {
        windowGone = true;
        return (await forward(view)) ?? gone(`${over.owner} is over it`);
      }
      if (over && (barred.has(over.pid) || keepsSecrets(over.owner))) return closed(over.owner);
      // Her own work is in one window. Another of the same app that shows from behind it is something else of theirs.
      const [hers, theirs] = [now.findIndex((w) => w.windowId === view.scene.snapshot.windowId), over ? now.indexOf(over) : -1];
      if (!within && over?.layer === 0 && over.pid === view.scene.snapshot.pid && hers >= 0 && theirs > hers) return `not done: that place is another window of ${view.scene.app}, behind the one you are working in. Stay in yours; if you do need the other one, choose it by name in the Window menu`;
      if (over?.windowId !== windowUnder(shot, at)?.windowId) {
        windowGone = over?.pid !== windowUnder(shot, at)?.pid;
        return gone('another window is there');
      }
    }
    return anywhere ? null : strays(view, places, now);
  }
  /** Test copies: the only processes in the picture. */
  let shownOnly: number[] | null = null;

  /** Does one command. Gives back what the model should know about it, or null when it simply worked. */
  async function perform(command: Command, view: Seen): Promise<string | null> {
    const { scene, shot } = view;
    if ((command.verb === 'click' || command.verb === 'double' || command.verb === 'right') && isControl(command.at) && !scene.controls[command.at.control - 1]) {
      const was = stoodFor.get(command.at.control);
      const now = was ? scene.controls.findIndex(({ label }) => label === was) : -1;
      if (now < 0) return `there is no ${command.at.control} on screen now${was ? `: it was "${was}", and shows only while its menu or panel is open. Open that by itself first, then look` : ''}`;
      command = { ...command, at: { control: now + 1 } };
    }
    // The first press in a window without the keyboard only gives it that.
    if (MAC && own(scene.snapshot.pid) && /^(?:click|double|right|type|key|drag)$/u.test(command.verb) && options.toStella?.()) await delay(80, undefined, { signal: life.signal });
    switch (command.verb) {
      case 'click':
      case 'double':
      case 'right': {
        let to = spot(view, command.at);
        if (!to) return isSeen(command.at) ? 'no picture to press in' : 'no such control';
        const known0 = controlAt(scene, command.at);
        const over = windowUnder(shot, to);
        let known = controlAt(scene, command.at);
        let there: Under | null = null;
        const parts = isSeen(command.at) ? (MAC ? ((await sight?.under(to)) ?? []) : near(scene, to)) : [];
        there = parts.find((part) => part.away === 0) ?? null;
        // The Dock lies over every window, and what is behind it isn't pressed.
        const dock = !!there?.pid && !!over && there.pid !== over.pid && programOf(there.pid)?.bundleId === 'com.apple.dock';
        if (!dock && !direct(scene, known0, command) && over && (barred.has(over.pid) || keepsSecrets(over.owner))) return closed(over.owner);
        const called = isSeen(command.at) ? command.at.seen : '';
        if (called && (over?.pid === scene.snapshot.pid || !MAC) && !parts.some((part) => part.label && akin(part.label, called))) {
          // Named as the app itself names it, but aimed beside it: the app knows where it is.
          const wanted = nameOf(called);
          const listed = wanted ? scene.controls.filter((c) => nameOf(c.label) === wanted) : [];
          if (listed.length === 1) {
            known = listed[0]!;
            to = spot(view, { control: scene.controls.indexOf(known) + 1 })!;
            there = null;
          }
        }
        if (isSeen(command.at) && !known) {
          const { seen } = command.at;
          // A little off a small icon, the app's own names say which one was meant.
          const meant = parts.find((part) => part.label && akin(part.label, seen) && part.frame.width < 400);
          if (meant && !(there?.label && akin(there.label, seen))) {
            there = meant;
            to = middle(meant.frame);
          } else if (!there && over && (parts.length || (over.pid === scene.snapshot.pid && scene.controls.length > 8)) && /\b(?:button|icon|tool|menu|tab|link|field|switch|checkbox|pen|pencil|brush)\b/iu.test(seen)) {
            // Bare canvas beside the app's controls: whatever she took for a button is not one.
            return `not pressed: there is nothing to press at that place, so ${seen} is not there. ${elsewhere(scene)}`;
          } else if (there?.label && !seen && /Button|MenuItem|Link|CheckBox|Tab$/u.test(there.role)) {
            return `not pressed: say what is there too, as in click @x,y ${there.label.slice(0, 60)}`;
          } else if (there?.label && !akin(there.label, seen) && /Button|MenuItem|Link|CheckBox|Tab$/u.test(there.role)) {
            const name = there.label.slice(0, 80);
            const beside = [...new Set(parts.filter((part) => part.away > 0 && part.label).map((part) => scene.controls.findIndex((c) => c.label === part.label)))].filter((n) => n >= 0).slice(0, 3);
            return `not pressed: the app calls what is there "${name}". If that is it, press it by that name: click @${Math.round(command.at.x)},${Math.round(command.at.y)} ${name}. ${beside.length ? `Beside it: ${beside.map((n) => `${n + 1} "${scene.controls[n]!.label.slice(0, 40)}"`).join(', ')}. ` : ''}${elsewhere(scene)}`;
          }
        }
        // Something painted has no label of its own, so what it was called stands in for one.
        const names = [there?.label ?? '', isSeen(command.at) ? command.at.seen.replace(/\b(?:empty|blank) (?=\w)/giu, '') : ''];
        const control = known ?? (there ? null : under(scene, to));
        const final = [control, ...names.map((label) => ({ label, editable: false }))].find((named) => named && needsWord(scene, named, null)) ?? null;
        const stop = command.verb === 'right' ? null : held(scene, final, null);
        if (stop) return stop;
        const pointer = state.cursor;
        if (direct(scene, known, command)) {
          await glide(to, true);
          acting();
          if (await pressed(scene, known, command.verb === 'right')) {
            nowIn(scene, null);
            return null;
          }
          deaf.add(nameFor(scene, known));
        }
        // Bare places are points on a canvas she is changing herself, one after the other.
        const checks = known || (isSeen(command.at) && command.at.seen);
        const [, same] = await Promise.all([
          glide(to, true),
          checks ? delay(Math.max(0, travel(to) - 110)).then(() => sameSpot(view, to, known, pointer)) : true,
        ]);
        // The picture there can move under a pointer that rests on it, or while a page loads. What the app calls it says whether it is still the same thing.
        const wanted = [known?.label, isSeen(command.at) ? command.at.seen : '', there?.label].filter((name): name is string => !!name);
        const stillThere = async () => MAC && wanted.length > 0 && (await eye().under(to)).some((part) => part.away === 0 && !!part.label && wanted.some((name) => akin(part.label, name)) && (!part.pid || part.pid === (there?.pid ?? scene.snapshot.pid)));
        if (!same && !(await stillThere())) return gone('it looks different');
        // Something she names in another window is a choice; a number or a bare place there is a slip.
        const astray = dock ? null : await landing(view, [to], isSeen(command.at) && !!command.at.seen && !options.only);
        if (astray && !(astray === GONE && !windowGone && (await stillThere()))) return astray;
        acting();
        await body().click(scene, to, known, command.verb === 'right' ? 'right' : 'left', command.verb === 'double' ? 2 : 1);
        const choice = command.verb === 'click' && known && paintChoice(scene.paint, known.ref);
        if (choice) {
          const until = performance.now() + 450;
          for (;;) {
            goOn();
            const current = await reader().snapshot(scene.snapshot.pid);
            const paint = paintSurface(current.bundleId, current.nodes);
            if (current.windowId !== scene.snapshot.windowId || !paint || JSON.stringify(paint.rect) !== JSON.stringify(scene.paint?.rect)) return gone('the canvas moved');
            if (selected(paint, choice)) break;
            if (performance.now() >= until) return 'Paint did not confirm that selection. The canvas was not pressed. Check the active tool and color before proceeding.';
            await delay(30, undefined, { signal: untilStop() });
          }
        }
        nowIn(scene, control?.editable ? control : null);
        if (MAC && !dock && over?.layer === 0 && over.pid !== scene.snapshot.pid) pressedIn = { pid: over.pid, secret: there?.role === 'AXSecureTextField' };
        return null;
      }
      case 'type': {
        let { at, text } = command;
        let missing = false;
        text = text.replace(/\{\{q(\d+)\}\}/giu, (_, n: string) => {
          const value = literals[Number(n) - 1];
          if (value === undefined) missing = true;
          return value ?? '';
        });
        if (missing || text.length > 4_000) return 'not typed: check the quote references and length';
        // "type 2026 budget" is text that starts with a number, not field 2026.
        if (at !== null && !scene.controls[at - 1]) {
          text = `${at} ${text}`;
          at = null;
        }
        const field = at === null ? (scene.controls.find((c) => c.focused && c.editable) ?? null) : scene.controls[at - 1]!;
        if (at === null && !field && scene.controls.some((c) => c.secret)) return 'not done: it is not certain which field has the keyboard, and one of them is private. Name the field by its number';
        if (field?.secret) return 'not done: that field is private; the person fills it in themselves';
        // A new line is Return to the app it is typed in: in a chat it sends, in a terminal it runs.
        const stop = text.includes('\n') ? held(scene, null, 'return') : null;
        if (stop) return stop;
        if (field && at !== null) {
          const to = spot(view, { control: scene.controls.indexOf(field) + 1 })!;
          await glide(to, true);
          const astray = await landing(view, [to]);
          if (astray) return astray;
          acting();
          if (command.replace) {
            // Typed out key by key, the rest is checked as it goes like any other text.
            const head = MAC ? /^[\s\S]{0,59}(?![\uDC00-\uDFFF])/u.exec(text)![0] : text;
            await body().fill(scene, field, to, head);
            nowIn(scene, field);
            if (head === text) return null;
            text = text.slice(head.length);
          } else {
            if (!field.focused) await body().focus(scene, field, to);
            nowIn(scene, field);
          }
        }
        if (!scene.snapshot.pid) return 'nowhere to type';
        for (let from = 0; from < text.length; ) {
          const astray = await forward(view);
          if (astray) return from ? `${astray}. Typing stopped after "${text.slice(Math.max(0, from - 30), from)}"` : astray;
          acting();
          const part = text.slice(from, from + TYPE_PART);
          // Never between the two halves of one character.
          const whole = /[\uD800-\uDBFF]$/u.test(part) ? text.slice(from, from + TYPE_PART + 1) : part;
          await body().type(scene, whole, untilStop());
          from += whole.length;
        }
        return null;
      }
      case 'key': {
        const focused = scene.controls.find((c) => c.focused) ?? null;
        const stop = held(scene, /^(?:space|return|enter)$/iu.test(command.key) && focused && !focused.editable ? focused : null, command.key);
        if (stop) return stop;
        // Everything selected and then Delete empties a board or a page: only when that is what they asked for, never to undo a slip of her own.
        const chord = command.key.toLowerCase().replace(/_/gu, '');
        const oneLine = !!focused?.editable && !/TextArea/u.test(focused.role) && /Text|Search|Combo|Edit/iu.test(focused.role);
        if (allSelected && !oneLine && /^(?:(?:cmd|command|ctrl|control|shift|alt|option)\+)*(?:delete|del|backspace|forwarddelete)$|^(?:cmd|command|ctrl|control)\+x$/u.test(chord) && !asksToClear(lastSaid) && !granted.has('delete')) {
          asked.add('delete');
          askedAt = Date.now();
          return `not done: that would ${WIPE} here, their work included, and they did not ask for it. Take away only what you made yourself, or ask them first`;
        }
        const undoes = /^(?:cmd|command|ctrl|control)\+z$/u.test(chord);
        if (undoes && undone.seen !== view) undone = { seen: view, steps: 0 };
        if (undoes && (undone.steps += command.times) > 3) return 'not done: at most 3 steps back at a time. Look at what is gone now: anything further back may be their own work';
        allSelected = /^(?:cmd|command|ctrl|control)\+a$/u.test(chord) || (allSelected && /^(?:shift|escape|esc)$/u.test(chord));
        for (let i = 0; i < command.times; i++) {
          if (i) await delay(30, undefined, { signal: life.signal });
          const astray = await forward(view);
          if (astray) return astray;
          acting();
          await body().key(scene, command.key);
        }
        if (/tab$/iu.test(command.key)) nowIn(scene, null);
        return null;
      }
      case 'scroll': {
        const placed = command.at !== null && !isControl(command.at) ? spot(view, command.at) : null;
        if (command.at !== null && !isControl(command.at) && !placed) return 'no picture to scroll in';
        const area = placed ? undefined : command.at === null ? scene.controls.filter((c) => c.actions.some((a) => a.startsWith('AXScroll'))).sort((a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height)[0] : scene.controls[(command.at as { control: number }).control - 1];
        const at = placed ? placed : area ? middle(area.frame) : scene.snapshot.windowFrame ? middle(scene.snapshot.windowFrame) : null;
        if (!at) return 'nothing to scroll';
        await glide(at, false);
        acting();
        await body().scroll(scene, at, area ?? null, command.direction, command.pages);
        return null;
      }
      case 'drag': {
        const places = command.points.map((at) => place(shot, at)).filter((at) => at !== null);
        if (places.length < 2) return 'no picture to drag in';
        const length = places.slice(1).reduce((sum, to, i) => sum + Math.hypot(to.x - places[i]!.x, to.y - places[i]!.y), 0);
        const ms = Math.min(1_400, 160 + length * 0.5);
        await glide(places[0]!, true);
        const astray = await landing(view, places);
        if (astray) return astray;
        acting();
        // Her pointer goes with it, corner by corner.
        const stopped = untilStop();
        const along = async () => {
          for (const [i, to] of places.slice(1).entries()) {
            const part = (ms * Math.hypot(to.x - places[i]!.x, to.y - places[i]!.y)) / (length || 1);
            emit({ cursor: { x: Math.round(to.x), y: Math.round(to.y), ms: Math.round(part), press: state.cursor?.press ?? 0 } });
            await delay(part, undefined, { signal: stopped });
          }
        };
        void along().catch(() => undefined);
        const held = scene.snapshot.windowId;
        const whereNow = async () => (MAC && held ? ((await sight?.windows())?.find((w) => w.windowId === held)?.frame ?? null) : null);
        const was = await whereNow();
        await body().drag(scene, places, ms);
        if (!was) return null;
        await delay(120, undefined, { signal: life.signal });
        const is = await whereNow();
        const same = (one: typeof was, other: typeof was) => (['x', 'y', 'width', 'height'] as const).every((side) => Math.abs(one[side] - other[side]) < 3);
        if (!is || same(was, is)) return null;
        const at = (point: Point) => `@${Math.round(point.x)},${Math.round(point.y)}`;
        return `that drag took hold of the window itself and moved it: it is at another place now, and nothing in it changed. If that is not what they asked for, drag ${at(command.points.at(-1)!)} ${at(command.points[0]!)} puts it back; then start further inside, on the canvas`;
      }
      case 'picture': {
        if (!MAC) return 'pictures can not be pasted here yet: use the tools of the app';
        const astray = await forward(view);
        if (astray) return astray;
        acting();
        const giveBack = lendClipboard(command.svg);
        if (typeof giveBack === 'string') return giveBack;
        try {
          await body().key(scene, 'cmd+v');
          // Apps read the clipboard a moment after the key.
          await delay(PASTED_MS);
        } finally {
          giveBack();
        }
        return null;
      }
      case 'open':
        return open(command.name);
      case 'quit':
        return quit(command.name);
      case 'run': {
        if (!MAC) return 'commands can not be run here yet';
        const verdict = weighScript(command.script);
        if (verdict === 'never') return 'not done: that touches passwords or keys, which you never do';
        if (verdict === 'ask' && !(granted.has('run') && runAsked === command.script)) {
          runAsked = command.script;
          asked.add('run');
          askedAt = Date.now();
          return 'not done: that removes, overwrites, goes online or changes the computer. Ask them first in plain words what will happen, as "Run it?", then send the very same line again on their yes';
        }
        granted.delete('run');
        acting();
        printed = await run(command.script.replace(/\\n/gu, '\n'), AbortSignal.any([life.signal, untilStop()]));
        return null;
      }
      case 'menu': {
        const pid = scene.snapshot.pid;
        if (!MAC || !sight || !pid) return 'menus can only be worked by hand here';
        const last = command.path.at(-1)!;
        if (/^quit\b/iu.test(last)) return quit(scene.app);
        const stop = held(scene, { label: last, editable: false }, null);
        if (stop) return stop;
        acting();
        let done = await sight.menu(pid, command.path, true);
        // Menus catch up a moment after the window does.
        for (let i = 0; i < 6 && !done?.item && done?.choices.length === 1 && /greyed out/u.test(done.choices[0]!); i++) {
          await delay(120, undefined, { signal: untilStop() });
          done = await sight.menu(pid, command.path, true);
        }
        if (done?.item) return null;
        if (done?.choices.length === 1 && /greyed out right now\)$/u.test(done.choices[0]!)) return `not done: ${done.choices[0]!.slice(1, -1)}. It is there but has nothing to act on: select what it is for first`;
        return `no such menu item. ${done?.choices.length ? `There is: ${done.choices.slice(0, 40).join(' | ')}` : `${scene.app} did not answer`}`;
      }
      case 'point':
      case 'box': {
        const control = controlAt(scene, command.at);
        const at = spot(view, command.at);
        if (!at) return 'nothing there to point at';
        mark({ id: `m${++markIds}`, kind: command.verb, rect: control?.frame ?? { x: at.x - 14, y: at.y - 14, width: 28, height: 28 }, text: command.text });
        return null;
      }
      case 'label': {
        inkSpent = true;
        const at = place(shot, command.at);
        if (!at) return 'no picture to write on';
        // A label written again near the same place replaces it: a score counting up, a caption.
        const near = state.marks.find((m) => m.kind === 'label' && Math.hypot(m.x - at.x, m.y - at.y) < 36);
        mark({ id: near?.id ?? `m${++markIds}`, kind: 'label', x: at.x, y: at.y, text: command.text, ink: state.ink });
        return null;
      }
      case 'draw': {
        inkSpent = true;
        const points = command.points.map((at) => place(shot, at)).filter((at) => at !== null);
        if (points.length < 2) return 'no picture to draw on';
        mark({ id: `m${++markIds}`, kind: 'stroke', points, color: state.ink.color });
        return null;
      }
      case 'list':
        mark({ id: 'list', kind: 'list', title: command.title, items: command.items.map((text) => ({ text, done: false })) });
        return null;
      case 'tick': {
        const list = state.marks.find((m) => m.kind === 'list');
        if (!list?.items[command.item - 1]) return 'no such list item';
        mark({ ...list, items: list.items.map((item, i) => (i === command.item - 1 ? { ...item, done: true } : item)) });
        return null;
      }
      case 'ink':
        inkSpent = false;
        emit({ ink: { color: command.color, large: command.large } });
        return null;
      case 'clear':
        emit({ marks: [], ink: OFF.ink });
        return null;
      default:
        return null;
    }
  }

  const allowed = (name: string) => !options.only || options.only.split(',').some((one) => plain(one) === plain(name));
  const closed = (name: string) =>
    `that is ${name}, which you can't work: tell them${MAC ? `. If they want it closed, "quit ${name}" does that` : ''}`;

  let runAsked = '';
  /** What the last command she ran gave back. */
  let printed = '';
  /** Numbers she has seen, and what they stood for: they change as menus and panels come and go. */
  const stoodFor = new Map<number, string>();

  /** An app that is running, by name: on this desktop first, else on another one or put away. */
  async function running(name: string): Promise<ListedWindow | null> {
    const among = (windows: ListedWindow[]) => {
      // Their own Stella before the one she lives in.
      const theirs = windows.filter((w) => allowed(w.appName)).sort((a, b) => Number(own(a.pid)) - Number(own(b.pid)));
      return theirs.find((w) => plain(w.appName) === plain(name)) ?? theirs.find((w) => plain(name).length > 2 && plain(w.appName).includes(plain(name))) ?? null;
    };
    const here = among(await windowsOpen());
    if (here || !MAC) return here;
    const checked = new Map<number, boolean>();
    const theirs = (pid: number) => checked.get(pid) ?? (checked.set(pid, !unseen(pid)), checked.get(pid)!);
    return among((await windowsOpen(true)).filter((w) => w.frame.height > 60 && plain(w.appName).includes(plain(name)) && theirs(w.pid)));
  }

  async function quit(name: string): Promise<string | null> {
    if (!MAC) return 'an app can only be closed with its own close button here';
    const found = await running(name);
    if (!found) return `${name} is not open`;
    acting();
    // Its own Quit item first: that works wherever its menus do. Asking it as the system does is not allowed everywhere.
    const took = await sight?.menu(found.pid, ['Quit'], true);
    if (!took?.item && !quitApp(found.pid)) return `${found.appName} did not take it`;
    if (target?.pid === found.pid) target = null;
    const until = performance.now() + 2_000;
    while (performance.now() < until) {
      await delay(100, undefined, { signal: life.signal });
      if (MAC ? !(await eye().windows(true)).some((w) => w.pid === found.pid) : !(await windowsOpen()).some((w) => w.pid === found.pid)) return null;
    }
    return `${found.appName} is still open: it may be asking whether to save`;
  }

  async function open(asked: string): Promise<string | null> {
    let name = asked;
    const url = /^https:\/\/\S{3,400}$/u.test(name) ? name : null;
    if (!url && /[/\\]|^-/u.test(name)) return 'only an app name or an https address can be opened';
    const windows = await windowsOpen();
    // "The browser" is the one they have open.
    if (ANY_BROWSER.test(name)) name = windows.find((w) => allowed(w.appName) && BROWSERS.test(w.appName))?.appName ?? (MAC ? ((await windowsOpen(true)).find((w) => allowed(w.appName) && BROWSERS.test(w.appName) && w.frame.height > 60 && !unseen(w.pid))?.appName ?? '') : 'Microsoft Edge');
    const app = name || (defaultBrowser() ?? 'Safari');
    name ||= path.basename(app, '.app');
    if (url ? options.only : !allowed(name)) return `${name} isn't on this computer`;
    const before = windows.find((w) => w.isActive)?.pid ?? 0;
    if (!MAC) {
      worker = opened(worker, 'hands');
      acting();
      const pid = await worker.open!(name);
      if (pid) target = { pid, since: before, at: performance.now() };
      if (url) await delay(350, undefined, { signal: life.signal });
      return null;
    }
    acting();
    const there = await running(url ? path.basename(defaultBrowser() ?? 'Safari', '.app') : name);
    if (there && !url) {
      const came = await bring(there.pid, there.windowId ?? null);
      options.trace?.({ what: 'brought', app: there.appName, pid: there.pid, window: there.windowId, up: came?.windowId ?? null, front: (await windowsOpen()).slice(0, 3).map((w) => [w.appName, w.windowId]) });
      if (own(there.pid)) options.toStella?.();
      if (came) {
        target = { pid: there.pid, since: before, at: performance.now() };
        return null;
      }
    }
    // It is there, with a window: starting it again would only open another.
    if (there && !url && !programOf(there.pid)?.known) return `${there.appName} is open, but its window did not come to the front. Press on it where it shows`;
    // One the system has lost track of would be started a second time. Its own program passes this on to the one that is there.
    const lost = there && !own(there.pid) ? programOf(there.pid) : null;
    const again = lost && !lost.known && BROWSERS.test(there!.appName) && !/^Safari/u.test(there!.appName) ? [lost.file, url!] : null;
    const child = Bun.spawn(again ?? (url ? ['/usr/bin/open', url] : ['/usr/bin/open', '-a', app]), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    if ((await child.exited) !== 0) return there ? `${name} is open, but the Mac did not bring it forward` : `the Mac did not open ${name}: there is no app by that name, or it is open already with no window`;
    const until = performance.now() + 2_600;
    while (performance.now() < until) {
      await delay(80, undefined, { signal: life.signal });
      const now = await windowsOpen();
      if (url && there && now[0]?.pid !== there.pid) await bring(there.pid, now.find((w) => w.pid === there.pid)?.windowId ?? null);
      const opened = url ? now.find((w) => w.isActive) : (now.find((w) => plain(w.appName) === plain(name)) ?? now.find((w) => w.isActive && w.pid !== before));
      if (opened && (opened.pid !== before || url)) {
        target = { pid: opened.pid, since: before, at: performance.now() };
        break;
      }
      if (opened && !url) break;
    }
    if (url) await delay(350, undefined, { signal: life.signal });
    return null;
  }

  // ---- The conversation ----

  const say = (kind: 'say' | 'ask', text: string, done: boolean, fresh: boolean) => {
    if (fresh) replyIds++;
    if (kind === 'ask' && done) {
      waitingForReply = text;
      askedAt = Date.now();
    }
    emit({ reply: { id: replyIds, kind, text, done } });
  };

  async function work() {
    let note = '';
    /** Their next words broke off her thinking before anything came of it. */
    let broken = false;
    /** The screen she was last sent. */
    let shown = null as Seen | null;
    let running = false;
    let request = '';
    // A reply starts a new task. The planner names the end state and the number of permitted presses
    // once in the same stream. Neither a later screen nor another batch can renew them.
    let replyTo = '';
    let goal = '';
    let remaining = Infinity;
    let steps = 0;
    let still = 0;
    let canvasMisses = 0;
    // Delivery is not success. A later toolbar click cannot prove that a
    // failed drag or point press worked. Keep its receipt across replies.
    const unconfirmed = new Set<string>();
    let unchangedInput = false;
    /** Presses in a row that got nowhere, and every state of the app this request has already been through. */
    let tries = 0;
    let been: Seen[] = [];
    let watching = null as { until: string; since: number } | null;
    /** The app may still be moving after the last action: what to make of it if it does, and how long to keep an eye on it. */
    let unsettled = null as { before: Seen; weigh: (after: Seen) => void; until: number; again: number } | null;
    /** What was done since they last spoke, for a long task to know how far it is. */
    let did: string[] = [];
    /** Places that had changed by the time of the press, in a row. */
    let changed = 0;
    /** Each step taken for this request, and how often. */
    const taken = new Map<string, number>();
    /** Waits in a row that ended on a screen that wasn't there yet: each asks it to hold still for longer. */
    let soon = 0;
    let typed = false;
    /** They got something for what they last said: an answer to read, or a step taken. */
    let answered = false;
    let nudged = false;
    /** The last step did not happen, and they have not been told. */
    let failure = '';
    /** What did not happen for this request and has not worked since. */
    const unmet = new Map<string, string>();
    /** Never nothing at all: they are waiting. */
    const stuck = (lines: string[]) => {
      options.trace?.({ what: 'came to nothing', lines });
      say('ask', 'I’m stuck on that one. Can you say it another way?', true, true);
      emit({ status: 'asking' });
    };
    halted = false;
    while (live()) {
      if (halted) {
        // Told to stop between two steps: there is no next one.
        halted = false;
        running = false;
        note = '';
        seen = null;
        unsettled = null;
        if (!inbox.length) break;
      }
      const heard = inbox.splice(0);
      if (!heard.length && !running) break;
      let aside = false;
      if (heard.length) {
        unmet.clear();
        taken.clear();
        unconfirmed.clear();
        unchangedInput = false;
        canvasMisses = 0;
        soon = 0;
        const cut = saidUntil > askedAt && heard[0]!.source === 'voice' && heard[0]!.startedAt !== undefined && heard[0]!.startedAt - saidUntil < SAME_BREATH_MS && !!lastSaid;
        const words = cut
          ? `HEARD "${[lastSaid, ...heard.map((h) => h.text)].join(' ').slice(-600)}" (the last part only came now, straight after the rest: "${heard.map((h) => h.text).join(' ')}". Read it as one, and leave what you have already done for the first part)`
          : heard.map((h) => `${h.source === 'typed' ? 'TYPED' : 'HEARD'} "${h.text}"`).join('\n');
        aside = !cut && (running || broken);
        broken = false;
        if (aside) running = true;
        replyTo = waitingForReply;
        waitingForReply = '';
        goal = '';
        remaining = replyTo ? 1 : Infinity;
        if (replyTo) granted.clear();
        note = [note, replyTo ? 'END OF OLD TASK. Everything above is history only.' : '', words, aside ? ASIDE : '', watching ? `(you were watching for: ${watching.until || 'a change'})` : ''].filter(Boolean).join('\n');
        const said = heard.map((h) => h.text).join(' ');
        // One breath can arrive in two parts: "write to Sam … " and "and send it". The second is no word of its own.
        lastSaid = cut ? `${lastSaid} ${said}` : said;
        note += quoteNote(lastSaid);
        // A short answer has meaning only with the question. Keep that scope through each result,
        // but never pass the assistant's own words to a permission check.
        request = replyTo ? `You asked: "${replyTo}". They answered: "${lastSaid}". Nothing else.` : lastSaid;
        if (!cut) spent = new Set();
        saidUntil = heard.at(-1)!.endedAt;
        if (asked.size) {
          // Only what they began to say with the question in front of them can answer it.
          const answers = heard.filter((h) => (h.startedAt ?? h.endedAt) >= askedAt).map((h) => h.text);
          if (answers.length) {
            for (const kind of asked) if (agrees(answers.join(' '), kind)) granted.add(kind);
            asked = new Set();
          } else note += '\n(said before your question was on screen, so it does not answer it)';
        }
        steps = 0;
        still = 0;
        tries = 0;
        answered = false;
        nudged = false;
        failure = '';
        did = [];
        been = [];
        if (inkSpent) emit({ ink: OFF.ink });
        inkSpent = false;
      }
      if (++steps > MAX_STEPS) {
        note += '\nYou have been at this for a long time: tell them where it stands and ask whether to go on.';
        steps = 0;
      }

      const stop = new AbortController();
      thinking = stop;
      const signal = AbortSignal.any([life.signal, stop.signal]);
      let ended = false;
      let fresh = heard.length > 0;
      let paused = false;
      let acted = 0;
      let ignored = false;
      const lines: string[] = [];
      const results: string[] = [];
      let view: Seen;
      let answer: Answer;
      let step = null as Message | null;
      let waited = false;
      let pressed = false;
      const askNow = tries >= MAX_TRIES || canvasMisses >= 2;
      let ribbonOnly = true;
      let workedCanvas = false;
      let sentInput = false;
      const moving = heard.length ? null : unsettled;
      unsettled = null;
      let moved = null as Seen | null;
      let stale = false;
      let doing = false;
      let early = null as Ahead['ran'];
      const began = performance.now();
      let firstMs: number | null = null;
      const hums = setTimeout(() => {
        if (firstMs === null && live() && !signal.aborted) say('say', 'Still thinking about this one.', true, true);
      }, LONG_THOUGHT_MS);
      try {
        const ready = ahead;
        ahead = null;
        const same = !!ready && heard.length === 1 && plain(ready.text) === plain(heard[0]!.text) && !running;
        if (ready) {
          ready.taken = true;
          if (same || ready.ran) await ready.running;
          early = ready.ran;
        }
        const first = heard.length ? steppedFor(heard[0]!.text) : null;
        if (heard.length) stepped = null;
        if (first && heardAt) emit({ timing: { respondMs: Math.max(0, first.at - heardAt), actMs: Math.max(0, first.at - heardAt) } });
        if (ready && same) {
          if (ready.told && first) note += doneAlready(first.line);
          view = ready.seen;
          answer = ready.answer();
          step = ready.step;
          shown = view;
          signal.addEventListener('abort', () => ready.abort.abort(), { once: true });
        } else {
          ready?.abort.abort();
          if (first) {
            // They went on talking: the first part is done, the rest is new.
            note += doneAlready(first.line);
            seen = null;
          }
          early = null;
          emit({ status: state.status === 'acting' ? 'acting' : 'thinking' });
          view = await current();
          signal.throwIfAborted();
          // Reuse a screen already in the conversation. An interrupted action may have changed it in the meantime.
          const reuse = aside && shown && sameView(shown, view);
          step = reuse ? brain!.step(note, null, undefined) : brain!.step(note, view.scene, view.shot?.picture);
          if (replyTo) {
            // Put the active request after the observation too, away from old plans in the history.
            step.text += goal
              ? `\nONLY TASK: ${goal}. ${remaining === 0 ? 'No more actions. Check the result and finish.' : Number.isFinite(remaining) ? `At most ${remaining} more presses.` : 'Stop as soon as that is true.'}`
              : `\nNEW TASK: ${request} An agreement is for exactly the offer in that question. Do not resume earlier plans. First line: for navigation or pressing a button, scope <number of presses now> <exact destination>, e.g. scope 1 open just the next item. For ANY edit or task with different steps, even one value, use scope work <exact change>, never a number: selecting and typing take separate steps. For a refusal just say or done. Then send the normal commands in this same reply.`;
          }
          answer = brain!.answer(step, signal, used(aside ? 'reply' : 'decide'), aside);
          if (!reuse) shown = view;
          sent('decide', view);
        }
        // She is already deciding on the first change she saw. If the app goes on changing, that decision is dropped for one on the newer look.
        if (moving && moving.again > 0) {
          const from = view;
          void (async () => {
            while (performance.now() < moving.until && !doing && !signal.aborted) {
              await delay(25, undefined, { signal });
              const now = await see();
              if (doing || signal.aborted) return;
              if (!sameView(from, now)) {
                moved = now;
                stop.abort();
                return;
              }
            }
          })().catch(() => undefined);
        }

        let replyOpen = false;
        let spoken = '';
        for (const [i, { label }] of view.scene.controls.entries()) if (label) stoodFor.set(i + 1, label);
        let shift = 0;
        for await (const { line, command, partial } of answer) {
          signal.throwIfAborted();
          firstMs ??= Math.round(performance.now() - began);
          if (command.verb === 'scope') {
            if (replyTo && !goal && !acted) {
              goal = command.goal;
              remaining = command.presses;
              request = goal;
              lines.push(line);
            }
            continue;
          }
          if (aside && !ASIDE_VERBS.has(command.verb)) {
            // She does it right away. On the screen she knows that is good; any other needs a new look first.
            if (!shown || !sameView(shown, view)) break;
            aside = false;
          }
          if (state.timing.respondMs === null && heardAt && command.verb !== 'ignore') emit({ timing: { ...state.timing, respondMs: Date.now() - heardAt } });
          if (fresh && command.verb !== 'ignore') {
            fresh = false;
            const over = !!state.reply && command.verb !== 'say' && command.verb !== 'ask';
            if (over || state.marks !== lasting()) emit({ marks: lasting(), reply: over ? null : state.reply });
          }
          // Never stream a victory message ahead of the actual result, even
          // when say and done are in the same answer as the action.
          if (!MAC && command.verb === 'say' && sentInput) continue;
          if (!MAC && (command.verb === 'say' || command.verb === 'done') && !sentInput && (unconfirmed.size || unchangedInput)) {
            options.trace?.({ what: 'completion withheld', unconfirmed: [...unconfirmed], unchangedInput });
            say('ask', 'I couldn’t verify a change in the app. Should I try another way?', true, true);
            paused = true;
            break;
          }
          if (command.verb === 'say' || command.verb === 'ask') {
            // One reply, however many lines it comes in: a second one would wipe the first before it could be read.
            // The model sometimes phrases an offer as a question in a say, especially mid-task. The question
            // they see is a stop, whatever verb she used. Don't read another command from this answer.
            const question = command.verb === 'ask' || (!partial && /[?？؟][\s\p{Pe}\p{Pf}"'’*_]*$/u.test(command.text));
            const hold = question || (aside && !command.resume);
            say(hold ? 'ask' : 'say', spoken ? `${spoken} ${command.text}` : command.text, !partial, !replyOpen && !spoken);
            replyOpen = partial;
            answered = true;
            failure = '';
            if (partial) continue;
            spoken = spoken ? `${spoken} ${command.text}` : command.text;
            lines.push(question ? `ask ${command.text}` : line);
            if (hold) {
              const kind = question ? kindOf(command.text) : null;
              if (kind) asked.add(kind);
              paused = true;
              break;
            }
            continue;
          }
          if (partial) continue;
          if (command.verb === 'unclear') {
            options.trace?.({ what: 'not a command', line: line.slice(0, 120) });
            // After a press she can start predicting SCREEN, even a whole transcript. Don't act on that
            // imaginary result. End this batch and get the real app back in front of her.
            if (acted) break;
            results.push([...line.matchAll(/(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)/gu)].some((pair) => Number(pair[1]) > 1000 || Number(pair[2]) > 1000)
              ? `"${line.slice(0, 80)}": those are pixels. Places go from 0 to 1000 across the picture and 0 to 1000 down it`
              : `"${line.slice(0, 80)}" was not done: ${formOf(line) ? `it is written like this: ${formOf(line)}` : 'it is not one of your commands'}`);
            break;
          }
          // One undo can remove a whole edit, including multiple key presses. Look before taking away more.
          const undo = command.verb === 'key' && /^(?:cmd|command|ctrl|control)\+z$/iu.test(command.key);
          if (undo) command.times = 1;
          lines.push(undo ? `key ${command.key}` : line);
          if (command.verb === 'title') {
            emit({ title: command.text });
            continue;
          }
          if (command.verb === 'done') {
            ended = true;
            break;
          }
          if (command.verb === 'bye') {
            void close();
            return;
          }
          if (command.verb === 'ignore') {
            ignored = true;
            continue;
          }
          if (command.verb === 'look') {
            waited = true;
            break;
          }
          if (command.verb === 'wait') {
            acted++;
            waited = true;
            const longest = Math.max(2, command.seconds) * 1_000;
            // Her own look, later: nothing is sent while what is on screen stays as it was.
            const after = lines.some((one) => STEP.test(one));
            watching = { until: command.until.replace(/^(?:until|for)\s+/iu, '') || (watching?.until ?? ''), since: watching?.since ?? Date.now() };
            emit({ status: 'acting' });
            const started = performance.now();
            const least = Math.min(MOST_SETTLED_MS, SETTLED_MS * 2 ** soon);
            const most = after ? longest : Math.max(longest, QUIET_MS);
            // After a step of hers the change may have come already, so holding still is enough. Otherwise something has to happen first.
            let last = await glance(view);
            const from = after ? last : view.shot;
            let since = performance.now();
            let moved = !after && !!from && !!last && !alike(view, from, last);
            let why = 'time';
            while (performance.now() - started < most) {
              rest();
              await delay(POLL_MS, undefined, { signal });
              const now = await glance(view);
              const at = performance.now();
              if (now && last && !alike(view, last, now)) since = at;
              moved ||= !!now && !!from && !alike(view, from, now);
              last = now ?? last;
              const held = at - since;
              if (moved ? held >= least : after && held >= least * 2) {
                why = moved ? 'changed and settled' : 'settled';
                break;
              }
              // Something that never stops moving is looked at when she said.
              if (moved && at - started >= longest) break;
            }
            options.trace?.({ what: 'waited', asked: command.seconds, ms: Math.round(performance.now() - started), why });
            if (why !== 'time') soon++;
            seen = null;
            break;
          }
          if (shift && !/^(?:key|type)$/u.test(command.verb)) await delay(shift, undefined, { signal });
          const draws = /^(?:point|box|label|draw|list|tick|ink|clear)$/u.test(command.verb);
          if (remaining === 0 && !draws) {
            lines.pop();
            ended = true;
            break;
          }
          if (command.verb === 'key' && command.times > remaining) {
            command.times = remaining;
            lines[lines.length - 1] = `key ${command.key} ${remaining}`;
          }
          // Two misses were enough: she says so instead of trying a third place.
          if (askNow && !draws) {
            // Nothing was pressed, so it isn't told as done.
            lines.pop();
            options.trace?.({ what: 'gave up', line });
            if (!lines.some((said) => /^(?:say|ask)\b/iu.test(said))) say('ask', `I can’t get this to work${state.title ? `: ${state.title.toLowerCase()}` : ''}. Can you show me where, or should I leave it?`, true, true);
            paused = true;
            break;
          }
          if (!draws) emit({ status: 'acting', marks: lasting() });
          // A place in the picture is only good until something changes: after a press she looks again first.
          const byEye = 'at' in command && command.at !== null && typeof command.at === 'object' && 'seen' in command.at && !draws;
          // Bare places one after another are points on a canvas, not things to find.
          const point = command.verb === 'click' && isSeen(command.at) && spot(view, command.at);
          const onCanvas = !!(point && view.scene.paint && insideCanvas(view.scene.paint.rect, point));
          const prepared = ribbonOnly && onCanvas && !!view.shot?.canvas;
          if (!prepared && byEye && pressed && 'at' in command && command.at !== null && typeof command.at === 'object' && 'seen' in command.at && command.at.seen) {
            // Not done, so it isn't told as done: the next look decides on it again.
            lines.pop();
            break;
          }
          // Once a drawing or a layout-changing action is made, subsequent
          // named points need a new look. sameSpot still checks the target.
          if (!draws && !(command.verb === 'click' && isControl(command.at) && paintChoice(view.scene.paint, controlAt(view.scene, command.at)?.ref ?? ''))) ribbonOnly = false;
          pressed ||= /^(?:click|double|right|drag)$/u.test(command.verb);
          typed = command.verb === 'type';
          if (/^(?:click|double|right|drag|type|open)$/u.test(command.verb)) allSelected = false;
          if (early && line === early.line) {
            sentInput = !MAC;
            // Taken while they were still talking.
            early = null;
            acted++;
            if (command.verb === 'open') {
              ended = false;
              break;
            }
            continue;
          }
          doing ||= !draws;
          const start = performance.now();
          const gesture = !MAC && (command.verb === 'drag' || ((command.verb === 'click' || command.verb === 'double' || command.verb === 'right') && isSeen(command.at))) ? command.verb : null;
          // Set before awaiting: helper refusals and timeouts throw.
          if (gesture) unconfirmed.add(gesture);
          if (!MAC && !draws) sentInput = true;
          const problem = await perform(command, view);
          if (gesture && !problem) unconfirmed.delete(gesture);
          options.trace?.({ what: 'action', verb: command.verb, ms: Math.round(performance.now() - start), ...(problem ? { problem: problem.slice(0, 160) } : {}) });
          if (problem === GONE && changed < 3) {
            changed++;
            stale = true;
            lines.pop();
            options.trace?.({ what: 'target changed', line });
            break;
          }
          if (problem !== GONE && !draws) changed = 0;
          if (problem) {
            if (/^(?:picture|run|drag|type|menu|open|quit)$/u.test(command.verb)) unmet.set(command.verb, `${line.slice(0, 80)}: ${problem.slice(0, 160)}`);
            results.push(`${command.verb === 'picture' ? 'picture' : line}: ${problem === GONE ? 'not pressed: that place keeps changing' : problem}`);
            acted++;
            break;
          }
          workedCanvas ||= onCanvas;
          unmet.delete(command.verb);
          if (!draws) {
            acted++;
            if (replyTo) {
              goal ||= request;
              remaining -= command.verb === 'key' ? command.times : 1;
              if (remaining === 0) break;
            }
            shift = 40;
          }
          // Opening something changes everything the rest of the answer was based on.
          if (command.verb === 'open') {
            ended = false;
            break;
          }
          if (undo || inbox.length) break;
        }
      } catch (error) {
        if (!live()) return;
        // The step she was about to take was not taken.
        if (halted) lines.pop();
        if (!stop.signal.aborted) {
          options.trace?.({ what: 'failed', error: error instanceof Error ? error.message : String(error) });
          if (error instanceof LiveHelperError && ++still <= MAX_STILL) {
            results.push(`that failed: ${error.message}`);
            acted++;
            seen = null;
          } else {
            emit({ status: 'ready', title: null, problem: error instanceof FireworksError || error instanceof TooMuch || error instanceof LiveHelperError ? error.message : 'Something went wrong. Say it again.' });
            brain!.remember(step ?? brain!.step(note, null, undefined), lines.join('\n'));
            return;
          }
        }
      } finally {
        clearTimeout(hums);
        doing = true;
        if (thinking === stop) thinking = null;
      }
      // Decided on a screen that has moved on since: the same question again, on the newest look.
      if ((moved || stale) && !acted && !halted && !inbox.length) {
        if (moved && moving) {
          options.trace?.({ what: 'moved on', afterMs: Math.round(performance.now() - began), lines });
          moving.weigh(moved);
          unsettled = { ...moving, again: moving.again - 1 };
          seen = moved;
        } else {
          seen = null;
        }
        running = true;
        steps--;
        continue;
      }
      // She thought and then sent nothing: remembered, it would read as if waiting had been the answer.
      const empty = !lines.length && !results.length && !inbox.length && !halted;
      if (!empty) brain!.remember(step ?? brain!.step(note, null, undefined), lines.join('\n'));
      options.trace?.({ what: 'answered', firstMs, lines, ...(results.length ? { results } : {}) });
      const askedNow = note;
      note = results.length ? `RESULT ${results.join('; ')}` : '';

      if (halted) {
        halted = false;
        if (!inbox.length) break;
        note = '';
        running = false;
        seen = null;
        continue;
      }

      if (paused) {
        emit({ status: 'asking' });
        return;
      }
      if (inbox.length) {
        running = running || acted > 0;
        broken = !acted && !lines.length;
        seen = acted ? null : seen;
        continue;
      }
      if (aside && !ended) {
        nudged = answered;
        if (!answered && !ignored) {
          // No explicit instruction to resume: don't silently restart the interrupted work.
          say('ask', 'I paused. What should I do next?', true, true);
          emit({ status: 'asking' });
          return;
        }
        note = ignored ? 'Carry on.' : `Now go on with the task as it stands, with what they last said: "${request.slice(-600)}".${answered ? ' They have your answer to it.' : ''} If that ended it, or all of it is done: done.${watching ? ` You were watching for: ${watching.until || 'a change'}.` : ''}`;
        continue;
      }
      // A refusal may need no action at all; don't nudge her into doing the very thing they declined.
      if (replyTo && ended && !acted && !failure && !unmet.size) break;
      const late = body().failed();
      // What was drawn is only known to be right once it has been seen.
      const drawn = lines.some((line) => /^drag\b/iu.test(line)) || lines.filter((line) => /^click @[\d.]+,[\d.]+$/iu.test(line)).length > 1;
      if (acted) failure = results.length ? results.at(-1)! : late ? 'the last action failed' : '';
      if (acted && !results.length) answered = true;
      if (ended && !acted && failure) {
        // Never "done" over something that did not happen.
        note = `You said done, but this did not happen: ${failure}. Do it another way now, or say plainly that you could not and why.`;
        failure = '';
        running = true;
        continue;
      }
      if (ended && !acted && unmet.size) {
        // Something else worked after it, which says nothing about this. Asked once.
        note = `Before you say done: these did not happen: ${[...unmet.values()].join('; ')}. Look at the picture: is what they asked for ("${request.slice(-600)}") really all there, in the window they meant? If so, done. If not, do what is missing, or say plainly what you could not do.`;
        unmet.clear();
        running = true;
        continue;
      }
      // What she did is only known to be done once it has been seen: with an action in it, "done" waits for the next look.
      const unseen = lines.some((line) => /^(?:click|double|right|type|add|key|drag|open|quit|menu|run|picture)\b/iu.test(line));
      if (ended && !late && !drawn && !unseen && (answered || nudged || ignored)) break;
      const acts = lines.filter((line) => STEP.test(line)).join('; ');
      const times = acts && !results.length ? (taken.get(acts) ?? 0) + 1 : 0;
      if (times) taken.set(acts, times);
      const again = times > 2 ? `\nYou are going round in circles: that was the same step for the ${times === 3 ? '3rd' : `${times}th`} time. Unless they asked for it that often or each time moves things on, don't send it again. What you read there is still above: use it. If it was meant to put something right, it does not: work out afresh what is wrong, or tell them what you can't get past.` : times > 1 ? `\nThat was the same step as before, for the ${times === 2 ? '2nd' : times === 3 ? '3rd' : `${times}th`} time. If they asked for it that often, or each time moves things on, go on. If it was meant to put something right, it does not: never send it again. Read what the screen says is still wrong, work it out afresh and do something different, or tell them what you can't get past.` : '';
      if (waited && acts) {
        // The wait was for what this very step does, not for something to watch.
        running = true;
        did.push(...lines.filter((line) => STEP.test(line)).map((line) => line.slice(0, 80)));
        const after = await see();
        const idle = sameView(view!, after);
        if (sentInput) unchangedInput = idle || !!results.length || !!late;
        if (idle) still++;
        else still = 0;
        const until = watching?.until;
        watching = null;
        soon = 0;
        note = [note, `RESULT you did: ${acts.slice(0, 400)}. Then you looked again${until ? ` (you were waiting until ${until})` : ''}. ${idle ? 'The screen looks the same as before that step: it did not help, or it needs longer. ' : ''}Steps attempted since they spoke: ${tally(did)}. Their latest words: "${request.slice(-600)}". When the picture shows all of that, done. If not, go on with what is left. If it is still loading, only wait again.${again}`].filter(Boolean).join('\n');
        if (still > MAX_STILL) return stuck(lines);
        continue;
      }
      if (waited) {
        running = true;
        if (watching) {
          steps--;
          const minutes = Math.round((Date.now() - watching.since) / 60_000);
          note = [note, `YOUR OWN LOOK (they said nothing). You are watching for: ${watching.until || 'a change'}. If it has happened, do what they asked for then. If not, only wait again.`, Date.now() - watching.since > WATCH_MS ? `You have watched for ${minutes} minutes: ask whether to go on.` : ''].filter(Boolean).join('\n');
        }
        continue;
      }
      watching = null;
      if (ignored && !acted) {
        // Not for Stella: whatever was under way goes on.
        if (!running) break;
        note = 'Carry on.';
        continue;
      }
      if (empty) {
        options.trace?.({ what: 'empty answer', nth: still + 1 });
        if (++still > MAX_STILL) return stuck(lines);
        running = true;
        const missing = '\nYour last reply had no command in it: only the thinking came, and nothing of that reaches the screen or them. Write the command lines now.';
        note = askedNow.replace(missing, '') + missing;
        continue;
      }
      if (!acted) {
        // A line that could not be read is nothing done: she is told how it is written, and they are told if it never works.
        if ((!running || nudged) && answered && !results.length) break;
        // It only talked while a task was open, or came back empty: let it go on from there, once.
        if (++still > 2) {
          if (answered && !results.length) break;
          return stuck(lines);
        }
        nudged ||= !answered;
        running = true;
        note = [note, answered ? 'Carry on, or done.' : `Nothing has been done or said yet about "${request.slice(-600)}". Send the command that does it now, or say what is in the way.`].filter(Boolean).join('\n');
        continue;
      }
      running = true;
      if (printed) {
        note = [note, `RESULT the command ${printed}`].filter(Boolean).join('\n');
        printed = '';
        still = 0;
        tries = 0;
        did.push(...lines.filter((line) => /^run\b/iu.test(line)).map((line) => line.slice(0, 80)));
        seen = null;
        continue;
      }
      if (late) {
        note = [note, `RESULT the last action failed: ${late instanceof Error ? late.message : 'no answer'}`].filter(Boolean).join('\n');
      }
      const before = view!;
      // What failed is the last line: the ones before it were done.
      for (const line of results.length ? lines.slice(0, -1) : lines) {
        if (/^(?:scope|title|say|done|wait|look|list|tick|point|label|overlay)\b/iu.test(line)) continue;
        const label = before.scene.controls[Number(/^\w+ (\d+)\b/u.exec(line)?.[1] ?? 0) - 1]?.label;
        did.push(/^picture\b/iu.test(line) ? 'picture' : (label ? line.replace(/^(\w+) \d+/u, `$1 "${label}"`) : line).slice(0, 80));
      }
      const soFar = tally(did);
      /** Several different steps of something done over and over may well end where they began. */
      const circled = !results.length && new Set(lines.filter((line) => /^(?:click|double|key|scroll)\b/iu.test(line))).size > 1;
      const kept = { tries, still, canvasMisses, been: [...been], note };
      const until = performance.now() + SETTLE_MS + STILL_MS;
      const weigh = (after: Seen) => {
      ({ tries, still, canvasMisses, note } = kept);
      been = [...kept.been];
      const done = lines
        .filter((line) => !/^(?:title|say)\b/iu.test(line))
        .map((line) => line.replace(/^picture\b.*/isu, 'picture (yours is in)').replace(/^(?:click|double|right) (\d+)$/u, (all, n: string) => (before.scene.controls[Number(n) - 1]?.label ? `${all.replace(` ${n}`, '')} "${before.scene.controls[Number(n) - 1]!.label}" (numbers may stand for other things now)` : all)))
        .join('; ')
        .slice(0, 400);
      // A ribbon selection or a status-bar coordinate change is not a canvas
      // edit. Conversely, a tiny patch of color can be the whole requested edit.
      const canvas = before.shot?.canvas;
      const comparable = canvas && after.shot?.canvas && before.scene.snapshot.windowId === after.scene.snapshot.windowId;
      const unchanged = comparable && canvas === after.shot?.canvas;
      if (comparable && !unchanged) canvasMisses = 0;
      else if (workedCanvas && unchanged) canvasMisses++;
      const quiet = workedCanvas && comparable ? unchanged : (!MAC || !circled || !!canvas) && sameView(before, after);
      if (sentInput) {
        unchangedInput = !!quiet || !!results.length || !!late;
        options.trace?.({ what: 'input result', changed: !quiet, confirmed: !unchangedInput && !unconfirmed.size, pending: [...unconfirmed] });
      }
      // Back where it was before: a menu opened and closed again is not a step forward.
      const back = !quiet && been.some((old) => sameView(old, after));
      if (!been.some((old) => sameView(old, before))) been.push(before);
      if (results.length || (pressed && quiet)) tries++;
      else if (!quiet) tries = 0;
      if (quiet) {
        still++;
        const last = lines.findLast((line) => /^(?:click|right) \d+/iu.test(line));
        const quietOne = last ? before.scene.controls[Number(/\d+/u.exec(last)![0]) - 1] : undefined;
        if (quietOne) deaf.add(nameFor(before.scene, quietOne));
        note = [note, `RESULT after ${done} the app looks the same as before, or nearly. Steps attempted since they spoke: ${soFar}. Compare how it was before with how it is now: a small change where you pressed, one digit even, means it worked and counts. A tool you just picked may be on without showing it: then use it. Otherwise that did nothing`].filter(Boolean).join('\n');
        if (still >= MAX_STILL) note += '. Tell them what is in the way.';
      } else {
        still = 0;
        note ||= back
          ? `RESULT after ${done} the app looks the way it did at an earlier step. Steps attempted since they spoke: ${soFar}. If they asked for going back and forth, count and go on; if not, that led nowhere: go another way. Their latest words: "${request.slice(-600)}".`
          : `RESULT the screen changed after: ${done}. Steps attempted since they spoke: ${soFar}. Compare how it was before with how it is now: if what they asked for happened, only done; if it did not, do it another way or say what is in the way. Their latest words: "${request.slice(-600)}". If that is all those asked, done; anything from before them is over. Never do it again for the same request. Otherwise go on with the rest of it.`;
      }
      if (workedCanvas && comparable) {
        note += unchanged
          ? '\nThe canvas pixels did NOT change. Ribbon changes are not progress. If that area already has the requested color, move on. Otherwise check the active tool, Color 1 and the target region; do not repeat this same sequence.'
          : '\nThe drawing itself changed. Check the result and continue with the remaining regions, not the one just completed.';
        if (canvasMisses >= 2) note += ' Two attempts left the canvas unchanged. No more presses: finish if correct, otherwise ask what to change.';
      }
      if (unconfirmed.size || unchangedInput) note += '\nThe last input has no verified result. Do not report completion. Check the actual target, try a different approach if safe, or ask.';
      note += again;
      if (tries >= MAX_TRIES) note += '\nThat is several tries that got nowhere. Stop: ask them, saying in a few plain words what you were after and what you see instead. No more presses.';
      else if (tries >= 2) note += '\nThat got nowhere twice. Go about it in a different way now: another tool, a menu item, a key or a command.';
      };
      weigh(await glimpse(before, typed, workedCanvas));
      if (still > MAX_STILL) {
        if (lines.some((line) => /^(?:say|ask)\b/iu.test(line))) break;
        return stuck(lines);
      }
      unsettled = { before, weigh, until, again: MAX_AGAIN };
    }
    if (live()) {
      granted = new Set();
      emit({ status: 'ready', title: null });
    }
  }

  /**
   * The next look after acting: the first one that shows a change, or how it is once a change would normally have begun.
   * She decides on that at once; the loop keeps looking meanwhile and starts over if the app moves on.
   */
  /** Just the picture, for telling whether the screen has settled. */
  const glance = async ({ shot }: Seen): Promise<Shot | null> => {
    if (MAC && shot) return eye().shoot(middle(shot.area), shownOnly).catch(() => null);
    return see().then((now) => now.shot, () => null);
  };
  /** The window she works in looks the same in both. */
  const alike = ({ scene }: Seen, a: Shot, b: Shot) => {
    const places = [a, b].flatMap(({ windows }) => windows.filter((w) => w.pid === scene.snapshot.pid).map((w) => w.frame));
    return sameShot(a, b, places.length ? places : null);
  };
  async function glimpse(before: Seen, typed: boolean, workedCanvas = false): Promise<Seen> {
    let started = performance.now();
    let view = await see();
    // Until the press has landed, looking the same says nothing about it.
    const landing = () => body().landing() && !!(started = performance.now());
    const unchanged = () => workedCanvas && before.shot?.canvas && view.shot?.canvas
      ? before.shot.canvas === view.shot.canvas
      : sameView(before, view);
    while (live() && !inbox.length && unchanged() && (landing() || performance.now() - started < (typed ? 90 : FIRST_CHANGE_MS))) {
      await delay(20, undefined, { signal: life.signal });
      view = await see();
    }
    return view;
  }

  const doneAlready = (line: string) => `\n(done already, while they were still talking: ${line}. Go on from there and never do it again)`;
  /** Steps that leave nothing to undo: they may start before the sentence is over. */
  const harmless = (command: Command, { scene }: Seen): boolean => {
    if (command.verb === 'scroll') return true;
    if (command.verb === 'open') return !/^https?:/iu.test(command.name);
    if (command.verb !== 'click') return false;
    const control = controlAt(scene, command.at);
    return !!control?.editable && !control.secret;
  };
  /** Takes the first step of an answer worked out ahead, when it is harmless; toward anything else her pointer only sets off. */
  function headStart(mine: Ahead) {
    if (mine.running) return;
    const dropped = () => !live() || mine.taken || mine !== ahead || mine.abort.signal.aborted;
    heardAt = 0;
    mine.running = (async () => {
      for await (const { line, command, partial } of mine.answer()) {
        if (dropped()) return;
        if (partial || command.verb === 'title') continue;
        if (!harmless(command, mine.seen)) {
          const to = command.verb === 'click' ? spot(mine.seen, command.at) : null;
          if (to) void glide(to, false).catch(() => undefined);
          return;
        }
        const at = Date.now();
        // Whole or not at all: once begun, the turn waits for it.
        stepped = mine.ran = { line, text: mine.text, at };
        const problem = await perform(command, mine.seen).catch(() => 'failed');
        if (problem) stepped = mine.ran = null;
        else options.trace?.({ what: 'early', line, text: mine.text });
        return;
      }
    })().catch(() => undefined);
  }

  const wake = () => {
    if (working || !live()) return;
    working = work()
      .catch((error: unknown) => {
        if (live()) emit({ status: 'ready', title: null, problem: error instanceof Error && error.name !== 'AbortError' ? 'Something went wrong. Say it again.' : null });
      })
      .finally(() => {
        working = null;
        if (inbox.length) wake();
      });
  };

  const halt = () => {
    waitingForReply = '';
    halted = !!working;
    halting.abort();
    halting = new AbortController();
    worker?.halt?.();
    inbox = [];
    thinking?.abort();
    ahead?.abort.abort();
    ahead = null;
  };

  const rest = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => void close(), IDLE_CLOSE_MS);
  };

  async function close() {
    if (state.status === 'off') return;
    halt();
    life.abort();
    if (idle) clearTimeout(idle);
    idle = null;
    const old = [lens, eyes, worker];
    lens = null;
    eyes = null;
    worker = null;
    hands = null;
    sight?.close();
    sight = null;
    seen = null;
    target = null;
    brain = null;
    literals = [];
    asked = new Set();
    granted = new Set();
    emit({ ...OFF, revision: state.revision, session: state.session });
    for (const helper of old) await helper?.close();
  }

  const start = () => {
    brain = createBrain(options.complete());
    // Warm: the helper starts and the first look is taken before the first word arrives.
    void see().catch((error: unknown) => {
      if (live()) emit({ problem: error instanceof LiveHelperError ? error.message : null });
    });
    rest();
    emit({ status: 'ready', needsConsent: false });
  };

  return {
    status: () => state,
    open(input: { mic: boolean; field: boolean }) {
      if (state.status !== 'off') return state;
      life = new AbortController();
      inbox = [];
      const consented = options.consented();
      emit({ ...OFF, revision: state.revision, session: state.session + 1, status: 'starting', home: options.home(), mic: input.mic, field: input.field && consented, needsConsent: !consented, logging: options.logging?.() ?? null });
      if (consented) start();
      return state;
    },
    accept() {
      if (state.status !== 'starting' || !state.needsConsent) return;
      options.consent();
      emit({ field: true });
      start();
    },
    close,
    /** What the person is probably about to have said: the answer is worked out while they finish. Nothing shows or happens yet. */
    anticipate(text: string, sure = false) {
      if (!live() || !brain || waitingForReply || working || inbox.length || plain(text) === '' || STOP.test(text)) return;
      if (ahead && plain(ahead.text) === plain(text)) {
        if (sure && !ahead.sure) {
          ahead.sure = true;
          headStart(ahead);
        }
        return;
      }
      // A step may have been taken for the words before these: the longer sentence goes on from it.
      const before = steppedFor(text);
      if (!before) stepped = null;
      const begun = ahead?.ran ? ahead.running : null;
      if (ahead?.ran) seen = null;
      ahead?.abort.abort();
      ahead = null;
      const abort = new AbortController();
      const signal = AbortSignal.any([life.signal, abort.signal]);
      void Promise.resolve(begun)
        .then(current)
        .then((view) => {
          if (signal.aborted || working || !brain) return;
          ahead?.abort.abort();
          const step = brain.step(`HEARD "${text}"${before ? doneAlready(before.line) : ''}${quoteNote(text)}`, view.scene, view.shot?.picture);
          ahead = { text, step, seen: view, abort, sure, told: !!before, ran: null, running: null, taken: false, answer: replay(brain.answer(step, signal, used('ahead'))) };
          sent('ahead', view);
          if (sure) headStart(ahead);
        })
        .catch(() => undefined);
    },
    /** The person started talking: look now, so the picture is ready with their last word. */
    listening() {
      if (!live() || state.needsConsent || working || looking) return;
      if (!seen || performance.now() - seen.at > REFRESH_MS) void see().catch(() => undefined);
    },
    hear(heard: LiveHeard) {
      const text = heard.text.trim().slice(0, 1_200);
      if (!live() || !brain || state.needsConsent || !text) return;
      rest();
      options.trace?.({ what: 'heard', text, source: heard.source, stop: heard.stop === true, sinceEndMs: Date.now() - heard.endedAt, busy: !!working });
      if (heard.stop || STOP.test(text)) {
        const busy = !!working;
        halt();
        granted = new Set();
        asked = new Set();
        emit({ status: 'ready', title: null, problem: null, reply: null });
        if (busy) brain.remember(brain.step(`HEARD "${text}"`, null, undefined), 'done');
        return;
      }
      if (waitingForReply && (heard.startedAt ?? heard.endedAt) < askedAt) {
        // A late transcript of words spoken before the question is context, not an answer or permission.
        brain.remember(brain.step(`HEARD "${text}" (before your question was on screen)`, null, undefined), 'wait');
        return;
      }
      heardAt = heard.endedAt;
      emit({ problem: null, timing: { respondMs: null, actMs: null } });
      inbox.push({ ...heard, text });
      // Steering: the answer being written is about the old direction. What is already under way finishes its one action.
      thinking?.abort();
      wake();
    },
    set(patch: Partial<Pick<LiveState, 'muted' | 'mic' | 'field' | 'logging'>>) {
      if (live()) emit(patch);
    },
    /** The orb was put somewhere else. */
    moved() {
      if (live()) emit({ home: options.home() });
    },
    fail(problem: string) {
      if (live()) emit({ problem });
    },
    clear() {
      if (live()) emit({ marks: [], reply: null });
    },
  };
}

/** Test copies only: the pictures themselves, for looking at what was sent. */
function keepPicture(dir: string, picture: string, text: string): string {
  const name = `${Date.now()}.${picture.startsWith('data:image/webp;') ? 'webp' : 'jpg'}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, name), Buffer.from(picture.slice(picture.indexOf(',') + 1), 'base64'), { mode: 0o600 });
    writeFileSync(path.join(dir, name.replace(/\.(?:jpg|webp)$/u, '.txt')), text, { mode: 0o600 });
    return name;
  } catch {
    return 'not kept';
  }
}
