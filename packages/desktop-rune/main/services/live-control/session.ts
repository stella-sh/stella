import { setTimeout as delay } from 'node:timers/promises';
import type { LiveHeard, LiveMark, LiveRect, LiveState } from '@stella/contracts/desktop/live-control';
import type { SnapshotDocument } from '@stella/node-shared/computer-use/mac-ax';
import { createBrain, type Answer, type Complete } from './brain.js';
import type { Command, Point, Target } from './commands.js';
import { FireworksError } from './fireworks.js';
import { LiveHelperError, openHelper, type HelperAction, type LiveHelper } from './helper.js';
import { locate } from './locate.js';
import type { MouseTarget } from './keys.js';
import type { LiveTrace } from './trace.js';
import { agrees, gaveWord, kindOf, needsWord, offLimits, repeats } from './risk.js';
import { readScene, type Control, type Scene } from './scene.js';

export type LiveSessionOptions = {
  changed: (state: LiveState) => void;
  /** The model for this session, chosen as it opens. */
  complete: () => Complete;
  consented: () => boolean;
  consent: () => void;
  /** Where Stella's pointer comes from and goes home to: the orb, in screen points. */
  home: () => { x: number; y: number };
  /** Test copies only: the app to work on without bringing it to the front of somebody's screen. */
  only?: string;
  trace?: LiveTrace;
  logging?: () => boolean | null;
};

type Seen = { scene: Scene; picture?: string; at: number };
/** What a look shows, for telling whether anything changed. Two pictures are compared as pictures. */
const sameView = (a: Seen, b: Seen) => a.scene.stamp === b.scene.stamp && (!a.picture || !b.picture || a.picture === b.picture);
type Ahead = { text: string; seen: Seen; abort: AbortController; answer: Answer };

const MAX_STEPS = 240;
const MAX_STILL = 5;
const FRESH_MS = 1_600;
const REFRESH_MS = 700;
/** Words that follow the last ones this closely belong to the same request. */
const SAME_BREATH_MS = 1_500;
const SETTLE_MS = 420;
const PRESS_MS = 110;
const PICTURE_MS = 900;
const BLIND_MS = 20_000;
const IDLE_CLOSE_MS = 30 * 60_000;

const OFF: LiveState = {
  revision: 0,
  status: 'off',
  session: 0,
  title: null,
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
const isSeen = (at: Target): at is { seen: string } => 'seen' in at;
const isControl = (at: Target): at is { control: number } => 'control' in at;

/** A stream that can be read from its start after it began. */
function replay<T>(source: AsyncIterable<T>): AsyncIterable<T> {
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
  return (async function* () {
    for (let i = 0; ; i++) {
      while (i >= got.length) {
        if (failure) throw failure;
        if (over) return;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      yield got[i]!;
    }
  })();
}

export function createLiveSession(options: LiveSessionOptions) {
  let state: LiveState = OFF;
  let hands: LiveHelper | null = null;
  let eyes: LiveHelper | null = null;
  let lens: LiveHelper | null = null;
  /** An app whose picture didn't come in time, and until when it is left alone. */
  let blind = { pid: 0, until: 0 };
  /** An action that failed after the session had moved on from waiting for it. */
  let late: unknown = null;
  let brain: ReturnType<typeof createBrain> | null = null;
  let life = new AbortController();
  let inbox: LiveHeard[] = [];
  let working: Promise<void> | null = null;
  let thinking: AbortController | null = null;
  /** The person called it off: the task under way ends with the action it is in the middle of. */
  let halted = false;
  let ahead: Ahead | null = null;
  let seen: Seen | null = null;
  let looking: Promise<Seen> | null = null;
  let target: { pid: number; since: number } | null = null;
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

  const helpers = (): { hands: LiveHelper; eyes: LiveHelper; lens: LiveHelper } => {
    if (!hands?.alive() || !eyes?.alive() || !lens?.alive()) {
      void lens?.close();
      void eyes?.close();
      void hands?.close();
      hands = openHelper();
      eyes = openHelper(hands.dir, 'eyes');
      lens = openHelper(hands.dir, 'lens');
    }
    return { hands, eyes, lens };
  };

  /** The window's picture, or nothing: an answer without one beats a wait for one. */
  async function photograph(pid: number): Promise<string | undefined> {
    if (blind.pid === pid && performance.now() < blind.until) return undefined;
    const data = await Promise.race([helpers().lens.picture(pid).catch(() => undefined), delay(PICTURE_MS, undefined)]);
    if (!data) blind = { pid, until: performance.now() + BLIND_MS };
    return data ? toPicture(data) : undefined;
  }

  /** The window the person is in, or the one Stella just opened for them. Never Stella's own, never a password manager. */
  async function look(picture: boolean): Promise<Seen> {
    const { eyes } = helpers();
    const { windows } = await eyes.windows();
    const open = windows.filter((w) => w.bundleId && w.pid !== process.pid && !/^com\.stella\./iu.test(w.bundleId) && w.frame.width > 60 && w.frame.height > 40);
    const front = open.find((w) => w.isActive);
    if (target && front && front.pid !== target.pid && front.pid !== target.since) target = null;
    const window = (options.only ? open.find((w) => w.appName === options.only) : null) ?? (target && open.find((w) => w.pid === target!.pid)) ?? front ?? open.find((w) => !offLimits(w.bundleId!, w.appName));
    if (!window) return { scene: nothing('No app window is open.'), at: performance.now() };
    if (offLimits(window.bundleId!, window.appName)) return { scene: nothing(`${window.appName} is in front. It holds private information, so you can't see or work it.`), at: performance.now() };
    const others = [...new Set(open.filter((w) => w.pid !== window.pid && !offLimits(w.bundleId!, w.appName)).map((w) => w.appName))].slice(0, 12);
    const shot = picture ? photograph(window.pid) : undefined;
    const snapshot = await eyes.snapshot(window.pid);
    const scene = readScene(snapshot);
    if (others.length) scene.text += `\nALSO OPEN ${others.join(', ')}`;
    return { scene, picture: await shot, at: performance.now() };
  }

  const nothing = (text: string): Scene => ({ snapshot: { pid: 0, nodes: [], warnings: [] } as unknown as SnapshotDocument, app: '', title: '', text, controls: [], thin: false, stamp: text });

  const see = (picture: boolean): Promise<Seen> => {
    const next = (looking ?? Promise.resolve(null)).then(
      () => look(picture),
      () => look(picture),
    );
    looking = next;
    void next.then(
      (value) => {
        seen = value;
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
    return see(false);
  };

  // ---- Pointer ----

  /** Glides Stella's pointer there and resolves just before it lands, so the action and the arrival read as one. */
  async function glide(to: { x: number; y: number }, press: boolean) {
    const from = state.cursor ?? options.home();
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const ms = distance < 2 ? 0 : Math.round(Math.min(380, 150 + distance * 0.22));
    emit({ cursor: { x: Math.round(to.x), y: Math.round(to.y), ms, press: state.cursor?.press ?? 0 } });
    if (ms > 90) await delay(ms - 90, undefined, { signal: life.signal });
    if (press) emit({ cursor: { ...state.cursor!, press: state.cursor!.press + 1 } });
  }

  // ---- Carrying out ----

  const controlAt = (scene: Scene, at: Target): Control | null => (isControl(at) ? (scene.controls[at.control - 1] ?? null) : null);
  const spot = (scene: Scene, at: Exclude<Target, { seen: string }>): { x: number; y: number } | null => {
    if (isControl(at)) {
      const control = scene.controls[at.control - 1];
      if (!control) return null;
      const c = middle(control.frame);
      const area = scene.snapshot.windowFrame;
      if (control.editable) c.x = control.frame.x + Math.min(28, control.frame.width / 2);
      return area ? { x: Math.min(Math.max(c.x, area.x + 4), area.x + area.width - 4), y: Math.min(Math.max(c.y, area.y + 4), area.y + area.height - 4) } : c;
    }
    return place(scene, at);
  };
  const place = (scene: Scene, at: Point) => {
    const area = scene.snapshot.windowFrame;
    return area ? { x: area.x + (at.x / 1000) * area.width, y: area.y + (at.y / 1000) * area.height } : null;
  };
  /** What is under a point, for judging what clicking there would do. */
  const under = (scene: Scene, p: { x: number; y: number }): Control | null =>
    scene.controls
      .filter(({ frame: f }) => p.x >= f.x && p.x <= f.x + f.width && p.y >= f.y && p.y <= f.y + f.height)
      .sort((a, b) => a.frame.width * a.frame.height - b.frame.width * b.frame.height)[0] ?? null;

  const acting = () => {
    life.signal.throwIfAborted();
    if (state.timing.actMs === null && heardAt) emit({ timing: { ...state.timing, actMs: Date.now() - heardAt } });
  };
  /** A press can hold its app for a third of a second while the button animates; it has landed long before. */
  const act = async (scene: Scene, action: HelperAction, wait = false) => {
    acting();
    const done = helpers().hands.act(scene.snapshot, action);
    if (wait || action.kind !== 'click') return void (await done);
    let landed = false;
    void done.catch((error: unknown) => {
      if (landed) late = error;
    });
    await Promise.race([done, delay(PRESS_MS)]);
    landed = true;
  };
  const mouseIn = (scene: Scene): MouseTarget | null => {
    const { pid, windowId, windowFrame } = scene.snapshot;
    return windowId && windowFrame ? { pid, windowId, frame: windowFrame } : null;
  };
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

  /** Turns "the green circle" into its place in the window as it looks now. */
  async function settleOn(at: Target, scene: Scene, picture: string | undefined): Promise<{ at: Exclude<Target, { seen: string }>; words: string } | null> {
    if (!isSeen(at)) return { at, words: '' };
    const shown = picture ?? (await photograph(scene.snapshot.pid));
    return shown ? locate(options.complete(), at.seen, shown, life.signal) : null;
  }

  /** Does one command. Gives back what the model should know about it, or null when it simply worked. */
  async function perform(command: Command, scene: Scene, picture?: string): Promise<string | null> {
    switch (command.verb) {
      case 'click':
      case 'double':
      case 'right': {
        const placed = await settleOn(command.at, scene, picture);
        const to = placed && spot(scene, placed.at);
        if (!to) return isSeen(command.at) ? `can't see ${command.at.seen} in this window` : 'no such control';
        const control = controlAt(scene, command.at) ?? under(scene, to);
        // Something painted has no label of its own, so what is written on it and what it was called stand in for one.
        const labels = isSeen(command.at) ? [placed.words, command.at.seen].map((label) => ({ label, editable: false })) : [];
        const final = [control, ...labels].find((named) => named && needsWord(scene, named, null)) ?? null;
        const stop = command.verb === 'right' ? null : held(scene, final, null);
        if (stop) return stop;
        await glide(to, true);
        const how = { clickCount: command.verb === 'double' ? 2 : 1, mouseButton: command.verb === 'right' ? ('right' as const) : ('left' as const) };
        const known = controlAt(scene, command.at);
        if (known) await act(scene, { kind: 'click', ref: known.ref, ...how }, known.editable);
        else {
          const window = mouseIn(scene);
          if (!window) return 'no window to click in';
          acting();
          await helpers().hands.clickAt(window, to, how.mouseButton, how.clickCount);
        }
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
        if (field?.secret) return 'not done: that field is private; the person fills it in themselves';
        // A new line is Return to the app it is typed in: in a chat it sends, in a terminal it runs.
        const stop = text.includes('\n') ? held(scene, null, 'return') : null;
        if (stop) return stop;
        if (field) {
          await glide(spot(scene, { control: scene.controls.indexOf(field) + 1 })!, at !== null);
          if (at !== null && !field.focused) await act(scene, { kind: 'focus', ref: field.ref }).catch(() => act(scene, { kind: 'click', ref: field.ref }, true));
          if (command.replace && at !== null) {
            try {
              await act(scene, { kind: 'fill', ref: field.ref, text });
              return null;
            } catch {
              await act(scene, { kind: 'press', key: 'cmd+a' });
            }
          }
        }
        if (!scene.snapshot.pid) return 'nowhere to type';
        acting();
        await helpers().hands.type(scene.snapshot, text, life.signal);
        return null;
      }
      case 'key': {
        const focused = scene.controls.find((c) => c.focused) ?? null;
        const stop = held(scene, /^(?:space|return|enter)$/iu.test(command.key) && focused && !focused.editable ? focused : null, command.key);
        if (stop) return stop;
        for (let i = 0; i < command.times; i++) await act(scene, { kind: 'press', key: command.key });
        return null;
      }
      case 'scroll': {
        const area = command.at === null ? scene.controls.filter((c) => c.actions.some((a) => a.startsWith('AXScroll'))).sort((a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height)[0] : scene.controls[command.at - 1];
        if (!area) {
          await act(scene, { kind: 'press', key: { up: 'pageup', down: 'pagedown', left: 'left', right: 'right' }[command.direction] });
          return null;
        }
        await glide(middle(area.frame), false);
        await act(scene, { kind: 'scroll', ref: area.ref, direction: command.direction, pages: command.pages });
        return null;
      }
      case 'drag': {
        const from = place(scene, command.from);
        const to = place(scene, command.to);
        if (!from || !to) return 'no window to drag in';
        await glide(from, true);
        const window = mouseIn(scene)!;
        acting();
        void glide(to, false).catch(() => undefined);
        await helpers().hands.dragBetween(window, from, to, Math.min(380, 150 + Math.hypot(to.x - from.x, to.y - from.y) * 0.22));
        return null;
      }
      case 'open':
        return open(command.name);
      case 'point':
      case 'box': {
        const control = controlAt(scene, command.at);
        const placed = await settleOn(command.at, scene, picture);
        const at = placed && spot(scene, placed.at);
        if (!at) return isSeen(command.at) ? `can't see ${command.at.seen} in this window` : 'no such control';
        mark({ id: `m${++markIds}`, kind: command.verb, rect: control?.frame ?? { x: at.x - 14, y: at.y - 14, width: 28, height: 28 }, text: command.text });
        return null;
      }
      case 'label': {
        inkSpent = true;
        const at = place(scene, command.at);
        if (!at) return 'no window to write on';
        // A label written again near the same place replaces it: a score counting up, a caption.
        const near = state.marks.find((m) => m.kind === 'label' && Math.hypot(m.x - at.x, m.y - at.y) < 36);
        mark({ id: near?.id ?? `m${++markIds}`, kind: 'label', x: at.x, y: at.y, text: command.text, ink: state.ink });
        return null;
      }
      case 'draw': {
        inkSpent = true;
        const points = command.points.map((at) => place(scene, at)).filter((at) => at !== null);
        if (points.length < 2) return 'no window to draw on';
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

  async function open(name: string): Promise<string | null> {
    const url = /^https:\/\/\S{3,400}$/u.test(name) ? name : null;
    if (options.only) return `${name} isn't on this computer`;
    if (!url && /[/\\]|^-/u.test(name)) return 'only an app name or an https address can be opened';
    const { windows } = await helpers().eyes.windows();
    const before = windows.find((w) => w.isActive)?.pid ?? 0;
    const { hands } = helpers();
    if (hands.open) {
      const pid = await hands.open(name);
      if (pid) target = { pid, since: before };
      if (url) await delay(350, undefined, { signal: life.signal });
      return null;
    }
    const child = Bun.spawn(url ? ['/usr/bin/open', url] : ['/usr/bin/open', '-a', name], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    if ((await child.exited) !== 0) return `there is no app called ${name}`;
    const until = performance.now() + 2_600;
    while (performance.now() < until) {
      await delay(80, undefined, { signal: life.signal });
      const now = (await helpers().eyes.windows()).windows;
      const opened = url ? now.find((w) => w.isActive) : (now.find((w) => plain(w.appName) === plain(name)) ?? now.find((w) => w.isActive && w.pid !== before));
      if (opened && (opened.pid !== before || url)) {
        target = { pid: opened.pid, since: before };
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
    let wantPicture = false;
    /** The last action was at a place in the picture, so only another picture can show what it did. */
    let byEye = false;
    let typed = false;
    halted = false;
    while (live()) {
      const heard = inbox.splice(0);
      if (!heard.length && !running) break;
      if (heard.length) {
        const words = heard.map((h) => `${h.source === 'typed' ? 'TYPED' : 'HEARD'} "${h.text}"`).join('\n');
        note = [note, words, running && state.title ? `(you were in the middle of: ${state.title})` : ''].filter(Boolean).join('\n');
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
      try {
        const ready = ahead;
        ahead = null;
        if (ready && heard.length === 1 && plain(ready.text) === plain(heard[0]!.text) && !running) {
          view = ready.seen;
          answer = ready.answer;
          signal.addEventListener('abort', () => ready.abort.abort(), { once: true });
        } else {
          ready?.abort.abort();
          emit({ status: state.status === 'acting' ? 'acting' : 'thinking' });
          view = wantPicture ? await see(true) : await current();
          if (wantPicture && !view.picture) note = [note, 'RESULT no picture of this window is available; go by SCREEN'].filter(Boolean).join('\n');
          if (view.scene.thin && !view.picture) view = await see(true);
          wantPicture = false;
          signal.throwIfAborted();
          answer = brain!.answer(note, view.scene, view.picture, signal);
        }

        let replyOpen = false;
        let shift = 0;
        for await (const { line, command, partial } of answer) {
          signal.throwIfAborted();
          if (state.timing.respondMs === null && heardAt && command.verb !== 'ignore') emit({ timing: { ...state.timing, respondMs: Date.now() - heardAt } });
          if (fresh && command.verb !== 'ignore') {
            fresh = false;
            const answered = !!state.reply && command.verb !== 'say' && command.verb !== 'ask';
            if (answered || state.marks !== lasting()) emit({ marks: lasting(), reply: answered ? null : state.reply });
          }
          if (command.verb === 'say' || command.verb === 'ask') {
            say(command.verb, command.text, !partial, !replyOpen);
            replyOpen = partial;
            if (partial) continue;
            lines.push(line);
            if (command.verb === 'ask') {
              const kind = kindOf(command.text);
              if (kind) asked.add(kind);
              askedAt = Date.now();
              paused = true;
              break;
            }
            continue;
          }
          if (partial) continue;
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
            wantPicture = true;
            break;
          }
          if (command.verb === 'wait') {
            acted++;
            await delay(500, undefined, { signal });
            break;
          }
          if (shift && !/^(?:key|type)$/u.test(command.verb)) await delay(shift, undefined, { signal });
          const draws = /^(?:point|box|label|draw|list|tick|ink|clear)$/u.test(command.verb);
          if (!draws) emit({ status: 'acting', marks: lasting() });
          byEye = 'at' in command && command.at !== null && typeof command.at === 'object' && !isControl(command.at) && !draws;
          typed = command.verb === 'type';
          const problem = await perform(command, view.scene, acted ? undefined : view.picture);
          if (problem) {
            results.push(`${line}: ${problem}`);
            acted++;
            break;
          }
          if (!draws) {
            acted++;
            shift = 40;
          }
          // Opening something changes everything the rest of the answer was based on.
          if (command.verb === 'open') break;
          if (inbox.length) break;
        }
      } catch (error) {
        if (!live()) return;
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
        if (thinking === stop) thinking = null;
      }
      brain!.remember(note, lines.join('\n'));
      options.trace?.({ what: 'answered', lines, ...(results.length ? { results } : {}) });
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
      if (ended && !late) break;
      if (wantPicture) {
        running = true;
        continue;
      }
      if (ignored && !acted) {
        // Not for Stella: whatever was under way goes on.
        if (!running) break;
        note = 'Carry on.';
        continue;
      }
      if (!acted) {
        if (!running && lines.length) break;
        // It only talked while a task was open, or came back empty: let it go on from there, once.
        if (++still > 1) break;
        note = 'Carry on, or done.';
        continue;
      }
      running = true;
      if (late) {
        note = [note, `RESULT the last action failed: ${late instanceof Error ? late.message : 'no answer'}`].filter(Boolean).join('\n');
        late = null;
      }
      if (byEye || wantPicture) await delay(90, undefined, { signal: life.signal });
      const before = view!;
      const after = await settle(before, typed, byEye || (!!before.picture && before.scene.thin));
      if (sameView(before, after)) {
        still++;
        // A second press on something painted could undo the first, so a quiet one is not a reason to press again.
        const landed = byEye && !results.length;
        note = [note, landed ? 'RESULT the press landed; nothing else on screen changed. Do not repeat it. If that is all they asked, done, without a say. Otherwise go on with the rest of it.' : 'RESULT nothing on screen changed'].filter(Boolean).join('\n');
        wantPicture = still === 2;
        if (still >= MAX_STILL) note += '. Tell them what is in the way.';
        if (still > MAX_STILL) break;
      } else {
        still = 0;
        note ||= `RESULT ok, the screen changed after: ${lines.filter((line) => !/^(?:title|say)\b/iu.test(line)).join('; ').slice(0, 300)}. If that is all they asked, done. Never do it again for the same request. Otherwise go on with the rest of it.`;
      }
    }
    if (live()) {
      granted = new Set();
      emit({ status: 'ready', title: null });
    }
  }

  /** The next look after acting: as soon as the window differs, or once it has had time to. */
  async function settle(before: Seen, typed: boolean, picture: boolean): Promise<Seen> {
    const until = performance.now() + SETTLE_MS;
    let view = await see(picture);
    while (performance.now() < until && live() && !inbox.length) {
      if (!sameView(before, view)) {
        // Typed characters arrive one at a time: wait for the last of them.
        if (!typed) return view;
        const next = await see(false);
        if (next.scene.stamp === view.scene.stamp) return next;
        view = next;
        continue;
      }
      await delay(50, undefined, { signal: life.signal });
      view = await see(picture);
    }
    return view;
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
    halted = true;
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
    const old = [lens, eyes, hands];
    lens = null;
    eyes = null;
    hands = null;
    late = null;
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
    void see(false).catch((error: unknown) => {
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
    anticipate(text: string) {
      if (!live() || !brain || working || inbox.length || plain(text) === '' || STOP.test(text) || (ahead && plain(ahead.text) === plain(text))) return;
      ahead?.abort.abort();
      ahead = null;
      const abort = new AbortController();
      const signal = AbortSignal.any([life.signal, abort.signal]);
      void current()
        .then((view) => {
          if (signal.aborted || working || !brain || view.scene.thin !== !!view.picture && view.scene.thin) return;
          ahead?.abort.abort();
          ahead = { text, seen: view, abort, answer: replay(brain.answer(`HEARD "${text}"`, view.scene, view.picture, signal)) };
        })
        .catch(() => undefined);
    },
    /** The person started talking: look now, so the picture is ready with their last word. */
    listening() {
      if (!live() || state.needsConsent || working || looking) return;
      // Words about the controls are enough for most windows, and an answer without a picture starts sooner.
      const blank = !seen || seen.scene.thin;
      if (!seen || performance.now() - seen.at > REFRESH_MS || (blank && !seen.picture)) void see(blank).catch(() => undefined);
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

/** How a JPEG begins, in base64. */
const JPEG = '/9j/';

/** The window as a small JPEG: a full-size PNG of a browser takes longer to upload than the model takes to answer. */
async function toPicture(data: string): Promise<string> {
  if (data.startsWith(JPEG)) return `data:image/jpeg;base64,${data}`;
  const jpeg = await new Bun.Image(Buffer.from(data, 'base64')).jpeg({ quality: 68 }).bytes();
  return `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`;
}