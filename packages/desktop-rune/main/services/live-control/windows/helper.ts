import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import type { ListWindowsPayload, SnapshotDocument, SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';
import { bunExecutable } from '@stella/node-shared/shared/bun-executable';
import { screen } from '../../../../host/platform/index.ts';
import { LiveHelperError, type HelperAction, type LiveHelper } from '../helper.js';
import type { AgentPicture, AgentReading, AgentReply, AgentRequest, AgentWindow } from './protocol.js';

/**
 * Live control's hands and eyes on Windows, behind the same calls the Mac's answer. The agent speaks physical pixels;
 * everything on this side is in screen points, as the windows Stella draws in are.
 */
const AGENT = path.join(import.meta.dir, 'agent.ts');
const START_MS = 8_000;
const REQUEST_MS = 8_000;
const OPEN_MS = 10_000;
/** A press that opens a dialog can hold its app's answer until the dialog closes. It has landed; the next one mustn't wait. */
const HELD_MS = 700;
const LET_GO_MS = 250;

type Place = { x: number; y: number };
type Display = ReturnType<typeof screen.getAllDisplays>[number];
const escapes = new Set<() => void>();

/** Esc pressed twice within a second, in any app, while a session runs. */
export function onDoubleEscape(stop: () => void): () => void {
  escapes.add(stop);
  return () => void escapes.delete(stop);
}

const pixels = (d: Display): LiveRect => d.physical ?? { x: d.bounds.x * d.scaleFactor, y: d.bounds.y * d.scaleFactor, width: d.bounds.width * d.scaleFactor, height: d.bounds.height * d.scaleFactor };
const within = (r: LiveRect, p: Place) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
export const toPoints = (r: LiveRect): LiveRect => {
  const centre = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  const display = screen.getAllDisplays().find((d) => within(pixels(d), centre)) ?? screen.getPrimaryDisplay();
  const from = pixels(display);
  const k = display.scaleFactor || 1;
  return { x: display.bounds.x + (r.x - from.x) / k, y: display.bounds.y + (r.y - from.y) / k, width: r.width / k, height: r.height / k };
};
const toPixels = (p: Place): Place => {
  const display = screen.getDisplayNearestPoint(p);
  const from = pixels(display);
  const k = display.scaleFactor || 1;
  return { x: from.x + (p.x - display.bounds.x) * k, y: from.y + (p.y - display.bounds.y) * k };
};
const placed = (nodes: SnapshotNode[]): SnapshotNode[] => nodes.map((node) => ({ ...node, frame: node.frame ? toPoints(node.frame) : null, children: placed(node.children) }));

type Agent = ReturnType<typeof startAgent>;
function startAgent(role: string) {
  const child = spawn(bunExecutable(), [AGENT, role], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let gone = false;
  let seq = 0;
  let pending = '';
  let started = () => undefined as void;
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new LiveHelperError('missing', 'Live control couldn’t start on this computer.')), START_MS);
    started = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  ready.catch(() => undefined);
  const lost = () => {
    gone = true;
    for (const { reject } of waiting.values()) reject(new LiveHelperError('lost', 'Live control lost its connection.'));
    waiting.clear();
  };
  child.on('exit', lost);
  child.on('error', lost);
  child.stdin!.on('error', () => undefined);
  child.stdout!.on('data', (chunk: Buffer | string) => {
    pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
      const reply = JSON.parse(pending.slice(0, end)) as AgentReply;
      pending = pending.slice(end + 1);
      if ('event' in reply) {
        if (reply.event === 'ready') started();
        else for (const stop of escapes) stop();
        continue;
      }
      const asked = waiting.get(reply.id);
      waiting.delete(reply.id);
      if ('error' in reply) asked?.reject(new LiveHelperError(reply.stopped ? 'stopped' : reply.expected ? 'refused' : 'failed', reply.error));
      else asked?.resolve(reply.result);
    }
  });
  return {
    alive: () => !gone,
    busy: () => waiting.size > 0,
    close: () => {
      if (!gone) child.kill();
      lost();
    },
    async ask<T>(request: AgentRequest, ms = REQUEST_MS): Promise<T> {
      await ready;
      if (gone) throw new LiveHelperError('missing', 'Live control stopped.');
      const id = ++seq;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new LiveHelperError('slow', 'That app isn’t answering.'));
        }, ms);
        const settle = <A>(use: (value: A) => void) => (value: A) => {
          clearTimeout(timer);
          use(value);
        };
        waiting.set(id, { resolve: settle(resolve as (value: unknown) => void), reject: settle(reject) });
        child.stdin!.write(`${JSON.stringify({ id, ...request })}\n`);
      });
    },
  };
}

export function openWindowsHelper(name: 'hands' | 'eyes' | 'lens'): LiveHelper {
  let agent: Agent = startAgent(name);
  const held = new Set<Agent>();

  const halt = () => {
    for (const one of [agent, ...held]) if (one.alive()) void one.ask({ op: 'halt' }).catch(() => undefined);
  };

  const act = async (hwnd: number, action: HelperAction): Promise<unknown> => {
    const mine = agent;
    switch (action.kind) {
      case 'click': {
        const done = mine.ask({ op: 'click', hwnd, ref: action.ref, count: action.clickCount ?? 1, side: action.mouseButton ?? 'left' }, 60_000);
        const landed = await Promise.race([done.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), HELD_MS))]);
        if (!landed && agent === mine) {
          held.add(mine);
          agent = startAgent(name);
          void done.catch(() => undefined).finally(() => {
            held.delete(mine);
            mine.close();
          });
        }
        return null;
      }
      case 'fill':
        return mine.ask({ op: 'fill', hwnd, ref: action.ref, text: action.text });
      case 'focus':
        return mine.ask({ op: 'focus', hwnd, ref: action.ref });
      case 'press':
        return mine.ask({ op: 'key', hwnd, key: action.key });
      case 'scroll':
        return mine.ask({ op: 'scroll', hwnd, ref: action.ref, direction: action.direction, pages: action.pages ?? 1 });
    }
  };

  return {
    alive: () => agent.alive(),
    close: async () => {
      // Killed in the middle of a drag it would leave the button down.
      halt();
      for (const until = performance.now() + LET_GO_MS; agent.busy() && performance.now() < until; ) await delay(10);
      for (const one of [agent, ...held]) one.close();
    },
    windows: async (): Promise<ListWindowsPayload> => ({
      ok: true,
      warnings: [],
      windows: (await agent.ask<AgentWindow[]>({ op: 'windows' })).map((window) => ({
        appName: window.appName,
        bundleId: window.app.toLowerCase(),
        pid: window.pid,
        windowId: window.hwnd,
        title: window.title,
        frame: toPoints(window.frame),
        isActive: window.active,
      })),
    }),
    snapshot: async (pid: number): Promise<SnapshotDocument> => {
      const { window, nodes, selected } = await agent.ask<AgentReading>({ op: 'read', pid, limit: 1400 });
      return {
        ok: true,
        appName: window.appName,
        bundleId: window.app.toLowerCase(),
        pid,
        windowId: window.hwnd,
        windowTitle: window.title,
        windowFrame: toPoints(window.frame),
        nodeCount: 0,
        refCount: 0,
        warnings: [],
        selectedText: selected,
        nodes: placed(nodes),
      };
    },
    picture: async (pid: number) => {
      const taken = await agent.ask<AgentPicture | null>({ op: 'picture', pid });
      return taken ? { picture: `data:image/jpeg;base64,${taken.jpeg}`, tiles: new Uint8Array(Buffer.from(taken.tiles, 'base64')), across: taken.across, canvas: taken.canvas } : undefined;
    },
    act: async (snapshot, action) => {
      if (!snapshot.windowId) throw new LiveHelperError('missing', 'There is no window to work in.');
      return act(snapshot.windowId, action);
    },
    halt,
    type: async (snapshot, text, signal) => {
      signal.addEventListener('abort', halt, { once: true });
      try {
        await agent.ask({ op: 'type', hwnd: snapshot.windowId!, text }, 60_000);
      } finally {
        signal.removeEventListener('abort', halt);
      }
    },
    clickAt: async (target, at, side, count) => void (await agent.ask({ op: 'clickAt', hwnd: target.windowId, at: toPixels(at), side, count })),
    dragBetween: async (target, from, to, ms) => void (await agent.ask({ op: 'drag', hwnd: target.windowId, from: toPixels(from), to: toPixels(to), ms })),
    open: async (what) => (await agent.ask<{ pid: number }>({ op: 'open', name: what }, OPEN_MS)).pid,
  };
}