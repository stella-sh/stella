import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LiveHeard, LiveMark, LiveRect, LiveState } from '@stella/contracts/desktop/live-control';
import type { ListWindowsPayload, SnapshotDocument } from '@stella/node-shared/computer-use/mac-ax';
import { createBrain, type Answer, type Complete } from './brain.js';
import type { Command, Point, Target } from './commands.js';
import { FireworksError } from './fireworks.js';
import { realHands, windowHands, type Hands } from './hands.js';
import { LiveHelperError, openHelper, type LiveHelper } from './helper.js';
import type { LiveTrace } from './trace.js';
import { WIPE, agrees, asksToClear, gaveWord, keepsSecrets, kindOf, needsWord, offLimits, repeats } from './risk.js';
import { addPopup, readScene, type Control, type Scene } from './scene.js';
import { defaultBrowser, lendClipboard, quitApp } from './apps.js';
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
};

type Seen = { scene: Scene; shot: Shot | null; at: number };
/** Whether the app being worked on shows the same thing, pop-ups included. What else is on screen changes on its own. */
const sameView = (a: Seen, b: Seen) => {
  if (a.scene.stamp !== b.scene.stamp) return false;
  if (!a.shot || !b.shot) return true;
  const places = [a, b].flatMap(({ scene, shot }) => shot!.windows.filter((w) => w.pid === scene.snapshot.pid).map((w) => w.frame));
  return sameShot(a.shot, b.shot, places.length ? places : null);
};
const inFront = (shot: Shot, window: ScreenWindow, other: number | null | undefined) =>
  shot.windows.findIndex((w) => w.windowId === window.windowId) < shot.windows.findIndex((w) => w.windowId === other);
/** A step taken while the person was still talking, the words it was taken for, and when. */
type Step = { line: string; text: string; at: number };
type Ahead = {
  text: string;
  seen: Seen;
  abort: AbortController;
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

/** How often each step was taken, and which was the last: "click Go (2 times), type Rose (1 time); last: type Rose". */
const tally = (steps: string[]): string => {
  const times = new Map<string, number>();
  for (const step of steps) times.set(step, (times.get(step) ?? 0) + 1);
  const counts = [...times].slice(-12).map(([step, n]) => `${step} (${n} ${n === 1 ? 'time' : 'times'})`);
  return steps.length ? `${counts.join(', ')}; last: ${steps.at(-1)}` : 'nothing';
};
/** Asked for something over and over, where coming back to the same screen is the point. */
const ROUNDS = /\d|\b(?:times|twice|thrice|again and again|back and forth|repeat(?:edly)?|keep|until|each|every)\b/iu;
type ListedWindow = ListWindowsPayload['windows'][number];

const MAC = process.platform === 'darwin';
const MAX_STEPS = 240;
/** Tools an app usually keeps together, behind one button. */
const DRAWING = /\b(?:pens?|pencil|brush|marker|markup|draw(?:ing)?|ink|sketch(?:ing)?|squiggle)\b/iu;
const MAX_STILL = 5;
/** Presses that got nowhere before she stops and asks. */
const MAX_TRIES = 2;
/** The stronger model gets more goes: it tries something else each time. */
const MAX_TRIES_PLANNED = 4;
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
/** Work that takes a plan rather than one step: making something, going through many things, one thing after another. */
const PLANNED = /\b(?:draw(?:ing|n)?|paint(?:ing|ed)?|picture|sketch|design|build|code|script|program|organi[sz]e|arrange|sort|clean ?up|rename|compare|fill (?:in|out)|each|every|one by one|step by step|all (?:of )?(?:the|my|these|those)|until|and then|after that)\b/iu;
const LONG_TASK = 6;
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
  /** Kinds of final action the person was just asked about, and those they agreed to. An agreement is good for one. */
  let asked = new Set<string>();
  let granted = new Set<string>();
  /** When the last question was on screen, and when the person's last words ended. */
  let askedAt = 0;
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
  const body = (): Hands => (hands ??= MAC ? realHands(untilStop) : windowHands(() => {
    // One action can take several requests, and a stop can fall between two of them.
    goOn();
    return (worker = opened(worker, 'hands'));
  }));

  /** A still of the display a window is on. An answer without one beats no answer, so nothing here ever fails. */
  async function photograph(window: ListedWindow, all: ListedWindow[]): Promise<Shot | null> {
    if (MAC) {
      if (!sight?.alive()) sight = openSight();
      shownOnly = options.only ? all.filter((w) => allowed(w.appName)).map((w) => w.pid) : null;
      return sight.shoot(middle(window.frame), shownOnly).catch(() => null);
    }
    lens = opened(lens, 'lens');
    const started = performance.now();
    const data = await lens.picture!(window.pid).catch(() => undefined);
    if (!data) return null;
    return { ...data, area: window.frame, width: 0, height: 0, tile: 0, kB: Math.round((data.picture.length * 0.75) / 1024), ms: Math.round(performance.now() - started), windows: [] };
  }

  let menusOf = { pid: 0, names: [] as string[] };
  /** The screen as it is now: a picture of all of it, and what the app in front says about its own controls. */
  async function look(): Promise<Seen> {
    const eyes = reader();
    const { windows } = await eyes.windows();
    const open = windows.filter((w) => w.bundleId && !own(w.pid) && !/^com\.stella\./iu.test(w.bundleId) && allowed(w.appName) && w.frame.width > 60 && w.frame.height > 40);
    barred = new Set(windows.filter((w) => w.bundleId && offLimits(w.bundleId, w.appName)).map((w) => w.pid));
    const front = open.find((w) => w.isActive);
    // What was in front before may still be for a moment after opening another app; later than that, they went back to it.
    if (target && front && front.pid !== target.pid && (front.pid !== target.since || performance.now() - target.at > 2_600)) target = null;
    const window = (target && open.find((w) => w.pid === target!.pid)) ?? front ?? open.find((w) => !offLimits(w.bundleId!, w.appName));
    if (!window) return { scene: nothing('No app window is open.'), shot: null, at: performance.now() };
    const taken = photograph(window, open);
    if (offLimits(window.bundleId!, window.appName)) return { scene: nothing(`${window.appName} is in front. It keeps passwords or decides who gets in, so you can't work it: tell them so.${MAC ? ` If they want it closed, quit ${window.appName} does that.` : ''}`), shot: await taken, at: performance.now() };
    if (MAC && window.pid !== menusOf.pid) menusOf = { pid: window.pid, names: ((await sight?.menu(window.pid, [], false).catch(() => null))?.choices ?? []).slice(0, 14) };
    const others = [...new Set(open.filter((w) => w.pid !== window.pid && !offLimits(w.bundleId!, w.appName)).map((w) => w.appName))].slice(0, 12);
    const scene = readScene(await eyes.snapshot(window.pid));
    const shot = await taken;
    // Pop-ups, menus and sheets are windows of their own, in front of the one that was read.
    const popups = scene.snapshot.surfaces ? [] : (shot?.windows ?? []).filter((w) => w.pid === window.pid && w.windowId !== scene.snapshot.windowId && w.frame.width > 60 && w.frame.height > 40 && (w.layer > 0 || inFront(shot!, w, scene.snapshot.windowId)));
    for (const popup of popups.slice(0, 2)) addPopup(scene, (await sight?.inside(middle(popup.frame)).catch(() => [])) ?? []);
    if (menusOf.names.length) scene.text += `\nMENUS ${menusOf.names.join(', ')}`;
    if (others.length) scene.text += `\nALSO OPEN ${others.join(', ')}`;
    const closed = [...new Set(open.filter((w) => w.pid !== window.pid && offLimits(w.bundleId!, w.appName)).map((w) => w.appName))].slice(0, 6);
    // The installed Stella is an app like any other on their screen, and one she is kept out of: a player or a chat in it is hers to name, not to work.
    if (!options.only && windows.some((w) => w.pid !== process.ppid && /^com\.stella\./iu.test(w.bundleId ?? '') && w.frame.width > 200)) scene.text += "\nSTELLA'S OWN WINDOW IS OPEN TOO. Anything in it (a chat, a music player, an app inside Stella) you can't work, close or quit: say that at once and that they can close it there.";
    if (closed.length) scene.text += `\nOPEN BUT NOT FOR YOU TO WORK ${closed.join(', ')} ${MAC ? ' (quit <app name> still works)' : ''}`;
    return { scene, shot, at: performance.now() };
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
  const sent = (why: string, { shot, at, scene }: Seen) =>
    options.trace?.({
      what: 'picture',
      why,
      sent: !!shot,
      app: scene.app,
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
    windows?.find(({ layer, pid, frame: f }) => layer >= 0 && layer < 1_000 && !own(pid) && !(layer > 0 && f.width >= shot!.area.width && f.height >= shot!.area.height * 0.9) && at.x >= f.x && at.x < f.x + f.width && at.y >= f.y && at.y < f.y + f.height) ?? null;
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
  /** Why keys would not reach the app being worked on. */
  async function keysAstray({ scene }: Seen): Promise<string | null> {
    if (!MAC) return null;
    const front = (await sight?.windows())?.find((w) => w.layer === 0 && !own(w.pid));
    if (front && (barred.has(front.pid) || keepsSecrets(front.owner))) return closed(front.owner);
    if (!scene.snapshot.pid) return options.only ? 'no app is in front' : null;
    return front?.pid === scene.snapshot.pid ? null : `not done: ${front?.owner ?? 'another app'} is in front, so the keys would go there. "open ${scene.app}" brings it forward`;
  }
  /** Keys go to the app in front, so the one being worked on is brought there first, whatever covers it. */
  async function forward(view: Seen): Promise<string | null> {
    const astray = await keysAstray(view);
    if (!astray || !MAC || !view.scene.snapshot.pid || !view.scene.app) return astray;
    acting();
    const child = Bun.spawn(['/usr/bin/open', '-a', view.scene.app], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    if ((await child.exited) !== 0) return astray;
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
  /** They may well mean a window behind the one in front. */
  const OTHER_WINDOW = /\b(?:other|another|behind|back|previous|second|switch)\b/iu;
  /** Steps undone in a row for one request. */
  let undone = { of: '', steps: 0 };
  /** They want the window itself somewhere else or another size. */
  const MOVING = /\bwindow\b|\b(?:move|resize|bigger|smaller|side by side|out of the way)\b/iu;
  /** Select All was the last thing done: the next Delete takes everything. */
  let allSelected = false;
  /** A drawing tool that was just switched on and has not touched the canvas yet. */
  let tool: { name: string; dragHeld: boolean } | null = null;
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
    const now = await sight.windows();
    if (!now.length) return 'not done: the windows on screen could not be read';
    const mine = view.scene.snapshot.windowFrame;
    for (const at of places) {
      const over = windowUnder(shot, at, now);
      const within = !!mine && at.x >= mine.x && at.x < mine.x + mine.width && at.y >= mine.y && at.y < mine.y + mine.height;
      if (!anywhere && !within && over?.layer === 0 && over.pid !== view.scene.snapshot.pid) return strays(view, places, now);
      if (!anywhere && within && over?.layer === 0 && over.pid !== view.scene.snapshot.pid) return (await forward(view)) ?? GONE;
      if (over && (barred.has(over.pid) || keepsSecrets(over.owner))) return closed(over.owner);
      // Her own work is in one window. Another of the same app that shows from behind it is something else of theirs.
      const [hers, theirs] = [now.findIndex((w) => w.windowId === view.scene.snapshot.windowId), over ? now.indexOf(over) : -1];
      if (!within && over?.layer === 0 && over.pid === view.scene.snapshot.pid && hers >= 0 && theirs > hers && !OTHER_WINDOW.test(lastSaid)) return `not done: that place is another window of ${view.scene.app}, behind the one you are working in. Stay in yours; if you do need the other one, choose it by name in the Window menu`;
      if (over?.windowId !== windowUnder(shot, at)?.windowId) return GONE;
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
    switch (command.verb) {
      case 'click':
      case 'double':
      case 'right': {
        let to = spot(view, command.at);
        if (!to) return isSeen(command.at) ? 'no picture to press in' : 'no such control';
        const known0 = controlAt(scene, command.at);
        const over = windowUnder(shot, to);
        if (!direct(scene, known0, command) && over && (barred.has(over.pid) || keepsSecrets(over.owner))) return closed(over.owner);
        let known = controlAt(scene, command.at);
        let there: Under | null = null;
        const parts = isSeen(command.at) ? ((await sight?.under(to)) ?? []) : [];
        there = parts.find((part) => part.away === 0) ?? null;
        const called = isSeen(command.at) ? command.at.seen : '';
        if (/\bclos\w*\b/iu.test(called) && /\bwindow|\bboard|\bdocument|\bred\b/iu.test(called) && !mayClose()) return KEEP_OPEN;
        if (called && over?.pid === scene.snapshot.pid && !parts.some((part) => part.label && akin(part.label, called))) {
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
            return `not pressed: that is "${name}", not ${seen}. ${elsewhere(scene)} (Only if "${name}" is what you meant all along: click it by that name.)`;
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
        if (!same) return GONE;
        // Something she names in another window is a choice; a number or a bare place there is a slip.
        const astray = await landing(view, [to], isSeen(command.at) && !!command.at.seen && !options.only);
        if (astray) return astray;
        acting();
        await body().click(scene, to, known, command.verb === 'right' ? 'right' : 'left', command.verb === 'double' ? 2 : 1);
        nowIn(scene, control?.editable ? control : null);
        return null;
      }
      case 'type': {
        let { at, text } = command;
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
        if (undoes && undone.of !== lastSaid) undone = { of: lastSaid, steps: 0 };
        if (undoes && (undone.steps += command.times) > 3 && !/\bundo\b|\bback\b/iu.test(lastSaid)) return 'not done: that goes back past what you did, into their own work. At most 3 for one request: put right what you made in another way';
        if (/^(?:(?:cmd|command|ctrl|control|shift|alt|option)\+)+w$/u.test(chord) && !mayClose()) return KEEP_OPEN;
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
        const area = command.at === null ? scene.controls.filter((c) => c.actions.some((a) => a.startsWith('AXScroll'))).sort((a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height)[0] : scene.controls[command.at - 1];
        const at = area ? middle(area.frame) : scene.snapshot.windowFrame ? middle(scene.snapshot.windowFrame) : null;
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
        const whereNow = async () => (MAC && held && !MOVING.test(lastSaid) ? ((await sight?.windows())?.find((w) => w.windowId === held)?.frame ?? null) : null);
        const was = await whereNow();
        await body().drag(scene, places, ms);
        if (!was) return null;
        await delay(120, undefined, { signal: life.signal });
        const is = await whereNow();
        const same = (one: typeof was, other: typeof was) => (['x', 'y', 'width', 'height'] as const).every((side) => Math.abs(one[side] - other[side]) < 3);
        if (!is || same(was, is)) return null;
        // It took hold of the window, not of anything in it: what was grabbed is still under her pointer, so the way back is the same.
        goOn();
        await body().drag(scene, [places.at(-1)!, places[0]!], ms);
        await delay(120, undefined, { signal: life.signal });
        const back = await whereNow();
        return `that took hold of the window's own edge or top bar and moved the whole window, not anything in it. ${back && same(was, back) ? 'It is back where it was' : 'It is not back where it was: look where it is now'}. Start the drag further inside, on the canvas`;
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
        if (/^close\b/iu.test(last) && !mayClose()) return KEEP_OPEN;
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

  /** Closing a window or a document can lose their work or leave her working in the wrong one: only when they asked. */
  const CLOSING = /\b(?:close|closing|shut|quit|exit|get rid|dismiss|done with|leave)\b|\btabs?\b/iu;
  const mayClose = () => CLOSING.test(lastSaid) || granted.has('close');
  const KEEP_OPEN = 'not done: that closes a window or document of theirs, and they did not ask for it. Leave it open. If you are in the wrong window, go to the right one with the Window menu';
  const allowed = (name: string) => !options.only || options.only.split(',').some((one) => plain(one) === plain(name));
  const closed = (name: string) => /^stella\b/iu.test(name)
    ? 'that is Stella\'s own window, which you can\'t work. If it is not what you were after, the place was wrong: check it against the picture'
    : `that is ${name}, which you can't work: tell them${MAC ? `. If they want it closed, "quit ${name}" does that` : ''}`;

  let runAsked = '';
  /** What the last command she ran gave back. */
  let printed = '';
  /** Numbers she has seen, and what they stood for: they change as menus and panels come and go. */
  const stoodFor = new Map<number, string>();

  async function quit(name: string): Promise<string | null> {
    if (!MAC) return 'an app can only be closed with its own close button here';
    if (/^stella\b/iu.test(name)) return 'that is Stella herself, and she stays open. To end this session: bye';
    const windows = (await reader().windows()).windows.filter((w) => allowed(w.appName));
    const found = windows.find((w) => plain(w.appName) === plain(name)) ?? windows.find((w) => plain(w.appName).includes(plain(name)));
    if (!found) return `${name} is not open`;
    if (own(found.pid)) return 'that is Stella herself. To end this session: bye';
    // Quitting takes every window and tab along: only for an app they named, one she opened for them, or on their yes.
    const named = plain(found.appName).split(' ').some((word) => word.length > 2 && !/^(?:google|microsoft|apple|app|the)$/u.test(word) && plain(lastSaid).split(' ').includes(word));
    const asks = /\b(?:quit|close|exit|kill|shut|get rid)\b/iu.test(lastSaid) && !/\b(?:don'?t|never|not|tabs?|windows?)\b/iu.test(lastSaid.replace(/’/gu, "'"));
    const agreed = granted.has('quit') && plain(quitAsked).includes(plain(found.appName));
    if (!(asks && (named || broughtUp.has(found.pid))) && !agreed) return `not done: that quits all of ${found.appName}, with every window and tab in it. Ask them first, as "Quit ${found.appName}?". For one tab or window use its own close button or key`;
    granted.delete('quit');
    acting();
    // Its own Quit item first: that works wherever its menus do. Asking it as the system does is not allowed everywhere.
    const took = await sight?.menu(found.pid, ['Quit'], true);
    if (!took?.item && !quitApp(found.pid)) return `${found.appName} did not take it`;
    if (target?.pid === found.pid) target = null;
    const until = performance.now() + 2_000;
    while (performance.now() < until) {
      await delay(100, undefined, { signal: life.signal });
      if (!(await reader().windows()).windows.some((w) => w.pid === found.pid)) return null;
    }
    return `${found.appName} is still open: it may be asking whether to save`;
  }

  /** Apps that were not running until she opened them. */
  const broughtUp = new Set<number>();
  let quitAsked = '';

  async function open(asked: string): Promise<string | null> {
    let name = asked;
    const url = /^https:\/\/\S{3,400}$/u.test(name) ? name : null;
    if (!url && /[/\\]|^-/u.test(name)) return 'only an app name or an https address can be opened';
    const { windows } = await reader().windows();
    // "The browser" is the one they have open.
    if (ANY_BROWSER.test(name)) name = windows.find((w) => allowed(w.appName) && BROWSERS.test(w.appName))?.appName ?? (MAC ? '' : 'Microsoft Edge');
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
    const child = Bun.spawn(url ? ['/usr/bin/open', url] : ['/usr/bin/open', '-a', app], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    if ((await child.exited) !== 0) return `there is no app called ${name}`;
    const until = performance.now() + 2_600;
    while (performance.now() < until) {
      await delay(80, undefined, { signal: life.signal });
      const now = (await reader().windows()).windows;
      const opened = url ? now.find((w) => w.isActive) : (now.find((w) => plain(w.appName) === plain(name)) ?? now.find((w) => w.isActive && w.pid !== before));
      if (opened && !url && !windows.some((w) => w.pid === opened.pid)) broughtUp.add(opened.pid);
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
    emit({ reply: { id: replyIds, kind, text, done } });
  };

  async function work() {
    let note = '';
    let running = false;
    let steps = 0;
    let still = 0;
    /** Presses in a row that got nowhere, and every state of the app this request has already been through. */
    let tries = 0;
    let been: Seen[] = [];
    let watching = null as { until: string; since: number } | null;
    /** The app may still be moving after the last action: what to make of it if it does, and how long to keep an eye on it. */
    let unsettled = null as { weigh: (after: Seen) => void; until: number; again: number } | null;
    /** What was done since they last spoke, for a long task to know how far it is. */
    let did: string[] = [];
    /** Places that had changed by the time of the press, in a row. */
    let gone = 0;
    let typed = false;
    /** They got something for what they last said: an answer to read, or a step taken. */
    let answered = false;
    let nudged = false;
    /** The last step did not happen, and they have not been told. */
    let failure = '';
    /** What did not happen for this request and has not worked since. */
    const unmet = new Map<string, string>();
    /** The stronger model has this one: it takes a plan, or the quick one got stuck. */
    let hard = false;
    /** Never nothing at all: they are waiting. */
    const stuck = (lines: string[]) => {
      options.trace?.({ what: 'came to nothing', lines });
      say('ask', 'I’m stuck on that one. Can you say it another way?', true, true);
      askedAt = Date.now();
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
      if (heard.length) {
        unmet.clear();
        const cut = heard[0]!.source === 'voice' && heard[0]!.startedAt !== undefined && heard[0]!.startedAt - saidUntil < SAME_BREATH_MS && !!lastSaid;
        const words = cut
          ? `HEARD "${[lastSaid, ...heard.map((h) => h.text)].join(' ').slice(-600)}" (the last part only came now, straight after the rest: "${heard.map((h) => h.text).join(' ')}". Read it as one, and leave what you have already done for the first part)`
          : heard.map((h) => `${h.source === 'typed' ? 'TYPED' : 'HEARD'} "${h.text}"`).join('\n');
        note = [note, words, running && state.title ? `(you were in the middle of: ${state.title})` : '', watching ? `(you were watching for: ${watching.until || 'a change'})` : ''].filter(Boolean).join('\n');
        const said = heard.map((h) => h.text).join(' ');
        // One breath can arrive in two parts: "write to Sam … " and "and send it". The second is no word of its own.
        const sameBreath = heard[0]!.startedAt !== undefined && heard[0]!.startedAt - saidUntil < SAME_BREATH_MS;
        lastSaid = sameBreath ? `${lastSaid} ${said}` : said;
        if (!sameBreath) spent = new Set();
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
        hard = PLANNED.test(lastSaid) || (hard && running);
        did = [];
        been = [];
        tool = null;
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
      let waited = false;
      let pressed = false;
      /** The drawing tool this answer switched on. */
      let picked = '';
      hard ||= tries > 0 || !!failure || steps > LONG_TASK;
      const askNow = tries >= (hard ? MAX_TRIES_PLANNED : MAX_TRIES);
      const moving = heard.length ? null : unsettled;
      unsettled = null;
      let moved = null as Seen | null;
      let stale = false;
      let doing = false;
      let early = null as Ahead['ran'];
      const began = performance.now();
      let firstMs: number | null = null;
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
          answer = brain!.answer(note, view.scene, view.shot?.picture, signal, hard);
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
          if (state.timing.respondMs === null && heardAt && command.verb !== 'ignore') emit({ timing: { ...state.timing, respondMs: Date.now() - heardAt } });
          if (fresh && command.verb !== 'ignore') {
            fresh = false;
            const over = !!state.reply && command.verb !== 'say' && command.verb !== 'ask';
            if (over || state.marks !== lasting()) emit({ marks: lasting(), reply: over ? null : state.reply });
          }
          if (command.verb === 'say' || command.verb === 'ask') {
            // One reply, however many lines it comes in: a second one would wipe the first before it could be read.
            say(command.verb, spoken ? `${spoken} ${command.text}` : command.text, !partial, !replyOpen && !spoken);
            replyOpen = partial;
            answered = true;
            failure = '';
            if (partial) continue;
            spoken = spoken ? `${spoken} ${command.text}` : command.text;
            lines.push(line);
            if (command.verb === 'ask') {
              const kind = kindOf(command.text);
              if (kind) asked.add(kind);
              if (kind === 'quit') quitAsked = command.text;
              askedAt = Date.now();
              paused = true;
              break;
            }
            continue;
          }
          if (partial) continue;
          if (command.verb === 'unclear') {
            options.trace?.({ what: 'not a command', line: line.slice(0, 120) });
            results.push([...line.matchAll(/(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)/gu)].some((pair) => Number(pair[1]) > 1000 || Number(pair[2]) > 1000)
              ? `"${line.slice(0, 80)}": those are pixels. Places go from 0 to 1000 across the picture and 0 to 1000 down it`
              : `"${line.slice(0, 80)}" is not one of your commands`);
            continue;
          }
          lines.push(line);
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
            if (command.seconds <= 1) {
              await delay(400, undefined, { signal });
              break;
            }
            waited = true;
            // Her own look, later: nothing is sent while what is on screen stays as it was.
            watching = { until: command.until.replace(/^(?:until|for)\s+/iu, '') || (watching?.until ?? ''), since: watching?.since ?? Date.now() };
            emit({ status: 'acting' });
            const from = view.shot;
            const started = performance.now();
            for (;;) {
              rest();
              await delay(command.seconds * 1_000, undefined, { signal });
              const now = await see();
              if (!from || !now.shot || !sameShot(from, now.shot, null) || performance.now() - started > QUIET_MS) break;
            }
            break;
          }
          if (shift && !/^(?:key|type)$/u.test(command.verb)) await delay(shift, undefined, { signal });
          const draws = /^(?:point|box|label|draw|list|tick|ink|clear)$/u.test(command.verb);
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
          if (byEye && pressed && 'at' in command && command.at !== null && typeof command.at === 'object' && 'seen' in command.at && command.at.seen) {
            // Not done, so it isn't told as done: the next look decides on it again.
            lines.pop();
            break;
          }
          pressed ||= /^(?:click|double|right|drag)$/u.test(command.verb);
          typed = command.verb === 'type';
          // Return or Escape before the first stroke would only put the tool away again.
          if (tool && command.verb === 'key' && /^(?:return|enter|escape|esc)$/iu.test(command.key)) continue;
          if (tool && command.verb === 'drag' && command.points.length > 2 && !tool.dragHeld && /\bpen\b/iu.test(tool.name)) {
            tool.dragHeld = true;
            results.push(`${line}: not done yet: most pens of this kind draw straight lines between clicks, and a drag bends one point. The pen is on: give the same corners as bare clicks, click @x,y one per line in order, then key Return. Only if this pen is freehand, drag again`);
            acted++;
            break;
          }
          if (tool && /^(?:click|double|right|drag|open)$/u.test(command.verb)) tool = null;
          if (/^(?:click|double|right|drag|type|open)$/u.test(command.verb)) allSelected = false;
          if (early && line === early.line) {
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
          const problem = await perform(command, view);
          if (problem === GONE && gone < 3) {
            gone++;
            stale = true;
            lines.pop();
            options.trace?.({ what: 'target changed', line });
            break;
          }
          if (problem !== GONE && !draws) gone = 0;
          if (problem) {
            if (/^(?:picture|run|drag|type|menu|open|quit)$/u.test(command.verb)) unmet.set(command.verb, `${line.slice(0, 80)}: ${problem.slice(0, 160)}`);
            results.push(`${command.verb === 'picture' ? 'picture' : line}: ${problem === GONE ? 'not pressed: that place keeps changing' : problem}`);
            acted++;
            break;
          }
          unmet.delete(command.verb);
          if (!draws) {
            acted++;
            shift = 40;
          }
          // Opening something changes everything the rest of the answer was based on, and a tool says how it is used once it is on.
          const chosen = command.verb === 'click' ? (controlAt(view.scene, command.at)?.label ?? (isSeen(command.at) ? command.at.seen : '')) : '';
          if (command.verb === 'open' || DRAWING.test(chosen)) {
            if (command.verb === 'click') {
              picked = chosen;
              tool = { name: chosen, dragHeld: false };
            }
            ended = false;
            break;
          }
          if (inbox.length) break;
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
            emit({ status: 'ready', title: null, problem: error instanceof FireworksError || error instanceof LiveHelperError ? error.message : 'Something went wrong. Say it again.' });
            brain!.remember(note, lines.join('\n'));
            return;
          }
        }
      } finally {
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
      // Looks that found nothing yet leave no trace in the conversation: a long watch would push the rest of it out.
      const onlyWatched = waited && watching && note.startsWith('YOUR OWN LOOK') && lines.every((line) => /^(?:title|wait|look)\b/iu.test(line));
      if (!onlyWatched) brain!.remember(note, lines.join('\n'));
      options.trace?.({ what: 'answered', firstMs, ...(hard ? { planner: true } : {}), lines, ...(results.length ? { results } : {}) });
      note = results.length ? `RESULT ${results.join('; ')}` : '';

      if (halted) {
        halted = false;
        if (!inbox.length) break;
        note = '';
        running = false;
        seen = null;
        continue;
      }

      if (inbox.length) {
        running = running || acted > 0;
        seen = acted ? null : seen;
        continue;
      }
      if (paused) {
        emit({ status: 'asking' });
        return;
      }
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
        note = `Before you say done: these did not happen: ${[...unmet.values()].join('; ')}. Look at the picture: is what they asked for ("${lastSaid.slice(-300)}") really all there, in the window they meant? If so, done. If not, do what is missing, or say plainly what you could not do.`;
        unmet.clear();
        running = true;
        continue;
      }
      // What she did is only known to be done once it has been seen: with an action in it, "done" waits for the next look.
      const unseen = lines.some((line) => /^(?:click|double|right|type|add|key|drag|open|quit|menu|run|picture)\b/iu.test(line));
      if (ended && !late && !drawn && !unseen && (answered || nudged || ignored)) break;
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
      if (!acted) {
        if ((!running || nudged) && answered) break;
        // It only talked while a task was open, or came back empty: let it go on from there, once.
        if (++still > 2) {
          if (answered) break;
          return stuck(lines);
        }
        nudged ||= !answered;
        running = true;
        note = [note, answered ? 'Carry on, or done.' : `Nothing has been done or said yet about "${lastSaid.slice(-300)}". Send the command that does it now, or say what is in the way.`].filter(Boolean).join('\n');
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
        if (/^(?:title|say|done|wait|look|list|tick|point|label|overlay)\b/iu.test(line)) continue;
        const label = before.scene.controls[Number(/^\w+ (\d+)\b/u.exec(line)?.[1] ?? 0) - 1]?.label;
        did.push(/^picture\b/iu.test(line) ? 'picture' : (label ? line.replace(/^(\w+) \d+/u, `$1 "${label}"`) : line).slice(0, 80));
      }
      const soFar = tally(did);
      /** Several different steps of something done over and over may well end where they began. */
      const circled = ROUNDS.test(lastSaid) && !results.length && new Set(lines.filter((line) => /^(?:click|double|key|scroll)\b/iu.test(line))).size > 1;
      const kept = { tries, still, been: [...been], note };
      const until = performance.now() + SETTLE_MS + STILL_MS;
      const weigh = (after: Seen) => {
      ({ tries, still, note } = kept);
      been = [...kept.been];
      const quiet = !circled && sameView(before, after);
      // Back where it was before: a menu opened and closed again is not a step forward.
      const back = !quiet && !picked && !ROUNDS.test(lastSaid) && been.some((old) => sameView(old, after));
      if (!been.some((old) => sameView(old, before))) been.push(before);
      if ((picked && !results.length)) tries = 0;
      else if (tool) tries = 0;
      else if (results.length || (pressed && (quiet || back))) tries++;
      else if (!quiet) tries = 0;
      if (picked && !results.length) {
        still = 0;
        // Its menu closes and the app looks as it did before: only this says that the tool is on.
        note = `RESULT "${picked}" is on now, though the screen may not show it. Don't look for it again. Unless the picture offers choices for it, draw now, inside the app's window: a pen that makes lines wants one bare click @x,y for each corner, in order, and then key Return (a drag there only bends one point; after Return the pen is put away, so for the next line open its menu and pick it again, by themselves, before any corner); a freehand brush wants a drag. No key Escape before the drawing is finished: it puts the tool away. Their latest words: "${lastSaid.slice(-300)}".`;
      } else if (quiet) {
        still++;
        const last = lines.findLast((line) => /^(?:click|right) \d+/iu.test(line));
        const quietOne = last ? before.scene.controls[Number(/\d+/u.exec(last)![0]) - 1] : undefined;
        if (quietOne) deaf.add(nameFor(before.scene, quietOne));
        note = [note, 'RESULT nothing in the app changed'].filter(Boolean).join('\n');
        if (still >= MAX_STILL) note += '. Tell them what is in the way.';
      } else {
        still = 0;
        const done = lines
          .filter((line) => !/^(?:title|say)\b/iu.test(line))
          .map((line) => line.replace(/^picture\b.*/isu, 'picture (yours is in)').replace(/^(?:click|double|right) (\d+)$/u, (all, n: string) => (before.scene.controls[Number(n) - 1]?.label ? `${all.replace(` ${n}`, '')} "${before.scene.controls[Number(n) - 1]!.label}" (numbers may stand for other things now)` : all)))
          .join('; ')
          .slice(0, 400);
        note ||= back
          ? `RESULT after ${done} the app looks the way it did earlier: that did not get you further.`
          : `RESULT the screen changed after: ${done}. Done so far since they spoke: ${soFar}. Check in the picture that what they asked for really happened: if it did, only done; if it did not, do it another way or say what is in the way. Their latest words: "${lastSaid.slice(-300)}". If that is all those asked, done; anything from before them is over. Never do it again for the same request. Otherwise go on with the rest of it.${/(?:click @[\d.]+,[\d.]+; ){2,}key (?:return|enter)$/iu.test(done) ? ' That drawing is finished and its tool is off again: pick the tool anew before drawing anything else.' : ''}${DRAWING.test(done) || /\btool\b/iu.test(done) ? ' A tool you picked stays on, often with only a small hint to show for it: read the hint, then use the tool on the canvas. If the hint says to click for lines, it wants one bare click @x,y for each corner, in order, and then key Return: a drag there only bends one point. A freehand brush wants a drag. key Escape puts the tool away: only when the drawing is finished.' : ''}`;
      }
      if (tries >= MAX_TRIES_PLANNED) note += '\nThat is several tries that got nowhere. Stop: ask them, saying in a few plain words what you were after and what you see instead. No more presses.';
      else if (tries >= MAX_TRIES) note += '\nThat got nowhere twice. Go about it in a different way now: another tool, a menu item, a key or a command.';
      };
      weigh(await glimpse(before, typed));
      if (still > MAX_STILL) {
        if (state.reply) break;
        return stuck(lines);
      }
      unsettled = { weigh, until, again: MAX_AGAIN };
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
  async function glimpse(before: Seen, typed: boolean): Promise<Seen> {
    const started = performance.now();
    let view = await see();
    while (live() && !inbox.length && sameView(before, view) && performance.now() - started < (typed ? 90 : FIRST_CHANGE_MS)) {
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
      if (!live() || !brain || working || inbox.length || plain(text) === '' || STOP.test(text)) return;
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
          ahead = { text, seen: view, abort, sure, told: !!before, ran: null, running: null, taken: false, answer: replay(brain.answer(`HEARD "${text}"${before ? doneAlready(before.line) : ''}`, view.scene, view.shot?.picture, signal, PLANNED.test(text))) };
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
        if (busy) brain.remember(`HEARD "${text}"`, 'done');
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
  const name = `${Date.now()}.jpg`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, name), Buffer.from(picture.slice(picture.indexOf(',') + 1), 'base64'), { mode: 0o600 });
    writeFileSync(path.join(dir, name.replace('.jpg', '.txt')), text, { mode: 0o600 });
    return name;
  } catch {
    return 'not kept';
  }
}
