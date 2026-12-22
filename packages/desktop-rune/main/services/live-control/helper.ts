import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import type { ActionPayload, ListWindowsPayload, SnapshotDocument } from '@stella/node-shared/computer-use/mac-ax';
import { resolveNativeHelperPath } from '../../native-helper-path.js';
import { coverPlaces } from './cover.js';
import { clickAt, dragBetween, typeInto, type MouseTarget } from './keys.js';
import { privatePlaces } from './scene.js';
import { openWindowsHelper } from './windows/helper.js';

/**
 * A desktop_automation daemon of Live control's own, warm for the whole session and spoken to over its v2 socket. It
 * reads windows through Accessibility, takes a picture of exactly one window, and works its controls without moving the
 * person's own pointer. The pointer Stella shows is ours (the overlay window), so the helper's is always off.
 *
 * A session runs two that share a folder: after an action a daemon holds its next read until the app settles, so the
 * one that looks is never the one that acts.
 */
export class LiveHelperError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'LiveHelperError';
  }
}

export type HelperAction =
  | { kind: 'click'; ref: string; clickCount?: number; mouseButton?: 'left' | 'right' }
  | { kind: 'fill'; ref: string; text: string }
  | { kind: 'focus'; ref: string }
  | { kind: 'press'; key: string }
  | { kind: 'scroll'; ref: string; direction: 'up' | 'down' | 'left' | 'right'; pages?: number };


const START_MS = 4_000;
const REQUEST_MS = 8_000;
const MOST_COVERED = 0.5;
const MAX_REPLY = 32 * 1024 * 1024;

type Reply<T> = {
  seq: number;
  ok: boolean;
  status: number;
  result?: T & { ok?: boolean; error?: string };
  error?: { code: string; message: string };
};

type Place = { x: number; y: number };
export type LiveHelper = {
  dir: string;
  alive: () => boolean;
  close: () => Promise<void>;
  windows: () => Promise<ListWindowsPayload>;
  snapshot: (pid: number) => Promise<SnapshotDocument>;
  picture: (pid: number) => Promise<string | undefined>;
  act: (snapshot: SnapshotDocument, action: HelperAction) => Promise<unknown>;
  type: (snapshot: SnapshotDocument, text: string, signal: AbortSignal) => Promise<void>;
  clickAt: (to: MouseTarget, at: Place, side: 'left' | 'right', count: number) => Promise<void>;
  dragBetween: (to: MouseTarget, from: Place, end: Place, ms: number) => Promise<void>;
  /** Brings an app or address up and gives back the process it is in. Only where the system has no command for it. */
  open?: (what: string) => Promise<number>;
};

export const openHelper = (shared?: string, name: 'hands' | 'eyes' | 'lens' = shared ? 'eyes' : 'hands'): LiveHelper =>
  process.platform === 'win32' ? openWindowsHelper(name) : openMacHelper(shared, name);

function openMacHelper(shared: string | undefined, name: 'hands' | 'eyes' | 'lens'): LiveHelper {
  const binary = process.platform === 'darwin' && resolveNativeHelperPath('desktop_automation');
  if (!binary) throw new LiveHelperError('missing', 'Live control isn’t available on this Mac.');
  // A private 0700 folder, short enough for a socket path.
  const dir = shared ?? mkdtempSync('/tmp/stella-live-');
  const socketPath = `${dir}/${name}.sock`;
  const child = Bun.spawn([binary, 'daemon', '--socket-path', socketPath, '--pid-file', `${socketPath}.pid`], {
    env: {
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      DIRHELPER_USER_DIR_SUFFIX: process.env.DIRHELPER_USER_DIR_SUFFIX,
      STELLA_COMPUTER_STATE_DIR: dir,
      STELLA_COMPUTER_SESSION: 'live',
      STELLA_COMPUTER_SCREENSHOT_MAX_LONG_EDGE: '1024',
      STELLA_PARENT_PID: String(process.pid),
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  let closed = false;
  let seq = 0;
  let budget = 0;

  const close = async () => {
    if (closed) return;
    closed = true;
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await child.exited;
    if (!shared) rmSync(dir, { recursive: true, force: true });
  };
  const alive = () => !closed && child.exitCode === null && !child.signalCode;

  const ready = (async () => {
    const deadline = performance.now() + START_MS;
    while (!existsSync(socketPath)) {
      if (!alive() || performance.now() > deadline) throw new LiveHelperError('missing', 'Live control couldn’t start on this Mac.');
      await Bun.sleep(8);
    }
  })();
  ready.catch(() => undefined);

  async function request<T>(operation: Record<string, unknown>): Promise<T> {
    await ready;
    if (!alive()) throw new LiveHelperError('missing', 'Live control stopped.');
    const id = ++seq;
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(socketPath);
      const chunks: Buffer[] = [];
      let size = 0;
      const fail = (code: string) => {
        clearTimeout(timer);
        socket.destroy();
        reject(new LiveHelperError(code, code === 'slow' ? 'That app isn’t answering.' : 'Live control lost its connection.'));
      };
      const timer = setTimeout(() => fail('slow'), REQUEST_MS);
      socket.once('error', () => fail('lost'));
      socket.once('connect', () => socket.write(`${JSON.stringify({ schemaVersion: 2, protocolVersion: 2, seq: id, operation })}\n`));
      socket.on('data', (chunk) => {
        const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += data.length;
        if (size > MAX_REPLY) fail('lost');
        else chunks.push(data);
      });
      socket.once('end', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    const reply = JSON.parse(raw) as Reply<T>;
    if (!reply.ok || !reply.result || reply.result.ok === false) {
      throw new LiveHelperError(reply.error?.code ?? 'failed', reply.error?.message ?? reply.result?.error ?? 'That didn’t work.');
    }
    return reply.result;
  }

  return {
    dir,
    alive,
    close,
    windows: () => request<ListWindowsPayload>({ type: 'list_windows' }),
    /** A fresh read every time: the helper would otherwise answer an identical request from a two-second cache. */
    snapshot: (pid: number) => {
      budget ^= 1;
      return request<SnapshotDocument>({
        type: 'snapshot',
        target: { pid },
        state: {
          path: `${dir}/state-${pid}`,
          raise: false,
          maxNodes: 1400 + budget,
          screenshotPolicy: 'never',
          inlineScreenshot: false,
        },
      });
    },
    /**
     * The window's picture, with anything private in it covered. macOS can take seconds over one, so it is asked for apart
     * from everything else, together with the controls it shows: what to cover has to be where it was at that moment.
     */
    picture: async (pid: number): Promise<string | undefined> => {
      budget ^= 1;
      const { screenshot, nodes, windowFrame } = await request<SnapshotDocument>({
        type: 'snapshot',
        target: { pid },
        state: { path: `${dir}/${name}-${pid}`, raise: false, maxNodes: 1400 + budget, screenshotPolicy: 'always', inlineScreenshot: true },
      });
      if (!screenshot?.data) return undefined;
      const places = privatePlaces(nodes);
      if (!places.length) return screenshot.data;
      // Something private with no place of its own, only the window's: this picture isn't sent.
      if (!windowFrame || places.some((place) => place.width * place.height > windowFrame.width * windowFrame.height * MOST_COVERED)) return undefined;
      const covered = await coverPlaces(Buffer.from(screenshot.data, 'base64'), places, windowFrame);
      return covered ? Buffer.from(covered).toString('base64') : undefined;
    },
    type: (snapshot, text, signal) => typeInto(snapshot.pid, text, signal),
    clickAt,
    dragBetween,
    act: (snapshot: SnapshotDocument, action: HelperAction) =>
      request<ActionPayload>({
        type: 'action',
        target: { pid: snapshot.pid },
        state: { path: `${dir}/state-${snapshot.pid}`, screenshotPolicy: 'never', inlineScreenshot: false },
        // The window the model looked at: the helper refuses if the app has moved on to another one.
        precondition: {
          observedStateId: String(snapshot.revision ?? 0),
          targetPid: snapshot.pid,
          targetBundleId: snapshot.bundleId ?? undefined,
          windowId: snapshot.windowId ?? undefined,
          windowTitle: snapshot.windowTitle ?? undefined,
          windowFrame: snapshot.windowFrame ?? undefined,
        },
        action: {
          ...action,
          options: { allowHid: true, coordinateFallback: true, raise: false, showOverlay: false, deferObservation: true, quickGlide: true },
        },
      }),
  };
}