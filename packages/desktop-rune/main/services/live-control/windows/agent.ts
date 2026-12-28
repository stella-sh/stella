import { startCom } from './com.js';
import { closest, forgetApps, installedApps, launch, launchApp } from './apps.js';
import { bringForward, CalledOff, callOffWhen, clickAt, drag, goOn, inFront, InputRefused, isDrawn, onDoubleEscape, press as pressKeys, type as typeText, wheel } from './input.js';
import { paintSurface } from './paint.js';
import { gestureMarks, photograph } from './picture.js';
import { find, focus, frameNow, intoView, isEditable, isFocused, isRow, press, readRef, readWindow, scroll, secretFocused, selection, setValue } from './uia.js';
import { appWindows, exists, foreground, minimizedWindows, popupsOver, programOf, rootOf, useRealPixels, type AppWindow } from './windows.js';
import type { AgentPicture, AgentRequest } from './protocol.js';
import { privatePlaces } from '../scene.js';

/**
 * The process that reads and works other apps for Live control on Windows. It is on its own because both can stall for as
 * long as the other app does, and because Windows only gives true pixels to a process that asks for them as it starts.
 * One JSON request per line in, one reply per line out; it leaves when its input closes.
 */
useRealPixels();
startCom('multithreaded');

const PICTURE_EDGE = 1024;
const say = (message: object) => void process.stdout.write(`${JSON.stringify(message)}\n`);

const windowFor = (hwnd: number): AppWindow => {
  const window = appWindows().find((open) => open.hwnd === hwnd);
  if (!window) throw new InputRefused('That window is gone.');
  return window;
};
/** The window a request is about, unless Windows keeps Stella out of it. */
const workable = (hwnd: number): AppWindow => {
  const window = windowFor(hwnd);
  if (programOf(window.pid).elevated) throw new InputRefused(`${window.appName} is running as administrator, and Windows doesn’t let Stella work it.`);
  return window;
};
const middle = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

async function click(hwnd: number, ref: string, count: number, side: 'left' | 'right'): Promise<void> {
  workable(hwnd);
  const element = find([hwnd, ...popupsOver(windowFor(hwnd))], readRef(ref));
  if (!element) throw new InputRefused('That control is gone.');
  const spot = () => {
    const frame = frameNow(element);
    return frame && middle(frame);
  };
  const byHand = async () => {
    intoView(element);
    const at = spot();
    if (!at) throw new InputRefused('That control is not on screen.');
    await clickAt(hwnd, at, side, count);
  };
  if (side === 'right' || count > 1) return byHand();
  if (!(await bringForward(hwnd))) throw new InputRefused('That window could not be brought to the front.');
  if (isEditable(element)) {
    if (focus(element) && isFocused(element)) return;
    return byHand();
  }
  // A row does what clicking it does in that app, which is not always being selected.
  if (isRow(element)) return byHand().catch((error: unknown) => {
    if (!press(element)) throw error;
  });
  goOn();
  if (!press(element)) await byHand();
}

async function fill(hwnd: number, ref: string, text: string): Promise<void> {
  workable(hwnd);
  const element = find([hwnd, ...popupsOver(windowFor(hwnd))], readRef(ref));
  if (!element) throw new InputRefused('That field is gone.');
  await bringForward(hwnd);
  if (!focus(element) || !isFocused(element)) {
    const frame = frameNow(element);
    if (frame) await clickAt(hwnd, middle(frame), 'left', 1);
  }
  goOn();
  if (!isFocused(element)) {
    if (!setValue(element, text)) throw new InputRefused('That field would not take the keyboard.');
    return;
  }
  if (isDrawn(hwnd) && setValue(element, text)) return;
  await write(hwnd, text, true);
}

async function write(hwnd: number, text: string, replace: boolean): Promise<void> {
  workable(hwnd);
  if (secretFocused()) throw new InputRefused('That field is private; the person fills it in themselves.');
  await typeText(hwnd, text, replace);
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const OPEN_MS = 6_000;

/** Brings an app forward, starting it when it isn't running. Gives back the process its window belongs to. */
async function open(name: string): Promise<{ pid: number }> {
  const url = /^https:\/\/\S{3,400}$/u.test(name);
  goOn();
  if (!url) {
    const running = closest(name, appWindows().map((window) => ({ name: window.appName, window })));
    if (running && (await bringForward(running.window.hwnd))) return { pid: running.window.pid };
    const away = closest(name, [...minimizedWindows()]);
    if (away && (await bringForward(away.hwnd))) return { pid: appWindows().find((window) => window.hwnd === away.hwnd)?.pid ?? 0 };
  }
  let app = url ? null : closest(name, installedApps());
  if (!url && !app) {
    forgetApps();
    app = closest(name, installedApps());
  }
  if (!url && !app) throw new InputRefused(`there is no app called ${name}`);
  const before = new Map(appWindows().map((window) => [window.hwnd, window.title]));
  const front = rootOf(foreground());
  goOn();
  if (!(app ? launchApp(app) : launch(name))) throw new InputRefused(`${name} would not open`);
  const until = performance.now() + OPEN_MS;
  while (performance.now() < until) {
    await wait(60);
    const now = appWindows();
    const opened = now.find((window) => !before.has(window.hwnd)) ?? now.find((window) => window.active && window.hwnd !== front) ?? (url ? now.find((window) => window.active && before.get(window.hwnd) !== window.title) : undefined);
    if (!opened) continue;
    await bringForward(opened.hwnd);
    return { pid: opened.pid };
  }
  if (url) return { pid: 0 };
  throw new InputRefused(`${name} was asked to open but no window has come up yet`);
}

/** SendInput reports insertion in the system queue, not acceptance by the
 * target. Wait for a repaint after release, with the pointer put back. */
async function gesture(hwnd: number, path: { x: number; y: number }[], apply: () => Promise<void>) {
  const window = workable(hwnd);
  if (!(await bringForward(hwnd))) throw new InputRefused('That window could not be brought to the front.');
  const menus = path.length === 1 ? popupsOver(window).join(',') : null;
  const before = gestureMarks(hwnd, path);
  await apply();
  const until = performance.now() + 320;
  do {
    goOn();
    if (!inFront(hwnd) || !exists(hwnd)) return;
    if (menus !== null && popupsOver(window).join(',') !== menus) return;
    const after = gestureMarks(hwnd, path);
    if (before && after && (before.length !== after.length || before.some((v, i) => after[i] !== v))) return;
    await wait(32);
  } while (performance.now() < until);
  throw new InputRefused('The input was sent, but no visible change was confirmed at the target. Check the tool, window and location. Do not claim success or blindly repeat the action.');
}

async function answer(request: AgentRequest): Promise<unknown> {
  switch (request.op) {
    case 'windows':
      return appWindows();
    case 'read': {
      const window = appWindows().filter((open) => open.pid === request.pid).sort((a, b) => Number(b.active) - Number(a.active))[0];
      if (!window) throw new InputRefused('That app has no window open.');
      const over = popupsOver(window);
      // Some apps list an open menu under the window as well as in its own.
      const listed = new Set<string>();
      const nodes = [...over.flatMap((hwnd) => readWindow(hwnd, 400, null, listed) ?? []), ...(readWindow(window.hwnd, request.limit, window.frame, listed) ?? [])];
      return { window, nodes, selected: window.active ? selection(window.pid) : null };
    }
    case 'picture': {
      const window = appWindows().filter((open) => open.pid === request.pid).sort((a, b) => Number(b.active) - Number(a.active))[0];
      if (!window) return null;
      const popups = popupsOver(window);
      const seen = new Set<string>();
      const read = [window.hwnd, ...popups].map((hwnd) => readWindow(hwnd, 1400, null, seen));
      // What can't be read can't be covered, so there is no picture of it.
      if (read.includes(null)) return null;
      const covered = privatePlaces(read.flatMap((nodes) => nodes ?? []));
      const canvas = !popups.length && read[0] ? paintSurface(window.app, read[0])?.rect : undefined;
      const taken = photograph(window.hwnd, popups, PICTURE_EDGE, covered, canvas);
      if (!taken) return null;
      const jpeg = await new Bun.Image(Buffer.from(taken.file)).jpeg({ quality: 68 }).bytes();
      return { jpeg: Buffer.from(jpeg).toString('base64'), tiles: Buffer.from(taken.tiles).toString('base64'), across: taken.across, canvas: taken.canvas } satisfies AgentPicture;
    }
    case 'click':
      return click(request.hwnd, request.ref, request.count, request.side);
    case 'fill':
      return fill(request.hwnd, request.ref, request.text);
    case 'focus': {
      workable(request.hwnd);
      const element = find([request.hwnd], readRef(request.ref));
      if (!element) throw new InputRefused('That field is gone.');
      await bringForward(request.hwnd);
      if (!focus(element)) throw new InputRefused('That field would not take the keyboard.');
      return null;
    }
    case 'key':
      workable(request.hwnd);
      return pressKeys(request.hwnd, request.key);
    case 'type':
      return write(request.hwnd, request.text, false);
    case 'scroll': {
      const window = workable(request.hwnd);
      const element = request.ref ? find([window.hwnd, ...popupsOver(window)], readRef(request.ref)) : 0;
      if (element && scroll(element, request.direction, request.pages)) return null;
      return wheel(window.hwnd, middle((element && frameNow(element)) || window.frame), request.direction, request.pages);
    }
    case 'clickAt':
      return gesture(request.hwnd, [request.at], () => clickAt(request.hwnd, request.at, request.side, request.count));
    case 'drag':
      return gesture(request.hwnd, request.places, () => drag(request.hwnd, request.places, request.ms));
    case 'open':
      return open(request.name);
    case 'halt':
      halts++;
      return null;
  }
}

/** How often they said stop. What was asked before the latest one is over, begun or not. */
let halts = 0;
let queue: Promise<unknown> = Promise.resolve();
const take = (line: string) => {
  const { id, ...request } = JSON.parse(line) as AgentRequest & { id: number };
  const asked = halts;
  const run = () => {
    if (request.op !== 'halt') callOffWhen(() => halts !== asked);
    return answer(request as AgentRequest).then(
      (result) => say({ id, result: result ?? null }),
      (error: unknown) => say({ id, error: error instanceof Error ? error.message : 'That didn’t work.', expected: error instanceof InputRefused, stopped: error instanceof CalledOff }),
    );
  };
  // In order, except the word to stop, which is for everything asked before it.
  if (request.op === 'halt') void run();
  else queue = queue.then(run);
};

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  pending += chunk;
  for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (line.trim()) take(line);
  }
});
process.stdin.on('end', () => process.exit(0));
onDoubleEscape(() => say({ event: 'escape' }));
if (process.argv[2] === 'hands') installedApps();
say({ event: 'ready' });