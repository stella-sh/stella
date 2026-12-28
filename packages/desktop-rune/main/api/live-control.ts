import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LiveHeard, LiveRect, LiveState } from '@stella/contracts/desktop/live-control';
import type { RuntimeOneShotCompletionRequest } from '@stella/contracts/protocol';
import { getLocalLlmCredential } from '@stella/node-shared/storage/llm-credentials';
import { BrowserWindow, powerMonitor } from '../../host/platform/index.ts';
import type { Complete } from '../services/live-control/brain.js';
import { fireworks } from '../services/live-control/fireworks.js';
import { liveEars } from '../services/live-control/ears.js';
import { onDoubleEscape } from '../services/live-control/keys.js';
import { onDoubleEscape as onDoubleEscapeWindows } from '../services/live-control/windows/helper.js';
import { createLiveSession } from '../services/live-control/session.js';
import { liveLog } from '../services/live-control/trace.js';
import { judgeTurn } from '../services/live-control/turn-judge.js';
import { hasMacPermission, requestMacPermission } from '../utils/macos-permissions.js';
import type { LiveWindow } from '../windows/live-window.js';
import type { OverlayWindowController } from '../windows/overlay-window.js';
import { fromWindow, notifyFromWindow, subscribe, type Caller } from './define.js';
import { liveControlChanged } from './events.js';
import { applyShortcutRegistration } from './shortcut-registration.js';
import { t } from '../services/i18n-service.js';

type Runner = {
  runOneShotCompletion(request: RuntimeOneShotCompletionRequest): Promise<{ text: string }>;
  cancelOneShotCompletion(request: { requestId: string }): Promise<unknown>;
};

type Options = {
  getDataDir: () => string | null;
  getMainContents: () => unknown;
  getRunner: () => Runner | null;
  getOverlay: () => OverlayWindowController | null;
  window: LiveWindow;
};

export const LIVE_CONTROL_SHORTCUT = 'Control+Shift+Space';

/** Raised when what Live control may see or send changes, so people are told again. */
const CONSENT = 3;
const CONSENT_FILE = 'live-control.json';
const EMPTY_MS = 180;

const SUPPORTED = process.platform === 'darwin' || process.platform === 'win32';

export const createLiveControlApi = (options: Options) => {
  let unwatch: (() => void) | null = null;
  let shown = false;

  const consentPath = () => {
    const dir = options.getDataDir();
    return dir ? path.join(dir, CONSENT_FILE) : null;
  };

  /** The person's Fireworks key when they saved one, else Stella's own quick model. */
  const complete = (): Complete => {
    const dir = options.getDataDir();
    const key = () => (dir ? getLocalLlmCredential(dir, 'fireworks')?.trim() || undefined : undefined);
    if (key()) return fireworks(key);
    return async function* (messages, signal) {
      const runner = options.getRunner();
      if (!runner) throw new Error('Stella isn’t ready yet.');
      const requestId = crypto.randomUUID();
      const cancel = () => void runner.cancelOneShotCompletion({ requestId }).catch(() => undefined);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const [system, ...rest] = messages;
        const { text } = await runner.runOneShotCompletion({
          agentType: 'general',
          systemPrompt: system!.text,
          userText: rest.map((m, at) => `${m.role === 'assistant' ? 'YOU ANSWERED' : 'THEN'}\n${at < rest.length - 1 ? (m.brief ?? m.text) : m.text}`).join('\n\n'),
          requestId,
          reasoningEffort: 'low',
          maxOutputTokens: 500,
          allowTrial: true,
        });
        yield `${text}\n`;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    };
  };

  const changed = (state: LiveState) => {
    options.window.send(state);
    options.getOverlay()?.sendLive(state);
    if (state.status !== 'off' || !shown) return;
    shown = false;
    unwatch?.();
    unwatch = null;
    powerMonitor.off('lock-screen', close);
    powerMonitor.off('suspend', close);
    // Long enough for the orb to leave.
    setTimeout(() => {
      if (shown) return;
      options.window.hide();
      options.getOverlay()?.endLive();
    }, 420);
  };

  const log = liveLog(options.getDataDir);
  const ears = liveEars();
  /** A copy that keeps a log says so once each time it starts, whatever was agreed before. */
  let toldOfLog = false;
  const session = createLiveSession({
    trace: log?.write,
    pictures: () => {
      const dir = process.env.RUNE_LIVE_TRACE_PICTURES === '1' && log?.on ? options.getDataDir() : null;
      return dir ? path.join(dir, 'live-pictures') : null;
    },
    logging: () => (log ? log.on : null),
    changed,
    complete,
    consented: () => {
      if (log?.on && !toldOfLog) return false;
      const file = consentPath();
      try {
        return !!file && existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as { consent?: number }).consent === CONSENT;
      } catch {
        return false;
      }
    },
    consent: () => {
      toldOfLog = true;
      const file = consentPath();
      if (file) writeFileSync(file, `${JSON.stringify({ consent: CONSENT })}\n`);
    },
    home: () => options.window.home(),
    yieldKeys: () => options.window.setTyping(false),
    toStella: () => {
      const main = BrowserWindow.getAllWindows().find((window) => window.webContents === options.getMainContents());
      if (!main || main.isFocused()) return false;
      main.focus();
      return true;
    },
    only: process.env.RUNE_LIVE_CONTROL_ONLY || undefined,
  });
  function close() {
    void session.close();
  }

  let opening: Promise<LiveState> | null = null;
  const open = () => {
    opening ??= begin().finally(() => {
      opening = null;
    });
    return opening;
  };
  const begin = async (): Promise<LiveState> => {
    if (!SUPPORTED) return session.status();
    if (session.status().status !== 'off') return session.status();
    if (process.platform === 'darwin' && !hasMacPermission('accessibility') && !(await requestMacPermission('accessibility')).granted) {
      throw new Error(t('app.chat.liveControl.needsAccess'));
    }
    shown = true;
    await Promise.all([options.window.show(), options.getOverlay()?.startLive()]);
    // macOS cuts a see-through window's shadow from what it shows just after it appears, and keeps that outline. Nothing
    // is drawn until then, so none stays behind; what we draw carries its own.
    if (process.platform === 'darwin') await delay(EMPTY_MS);
    unwatch = process.platform === 'win32' ? onDoubleEscapeWindows(close) : onDoubleEscape(close);
    powerMonitor.on('lock-screen', close);
    powerMonitor.on('suspend', close);
    return session.open({ mic: true, field: true });
  };

  /** One key in any app: starts Live control, and once it runs opens or closes the talk-or-type field. */
  const summon = () => {
    const state = session.status();
    if (state.status === 'off') return void open().catch((error: unknown) => console.warn('[live-control]', error));
    if (!state.needsConsent) session.set({ field: !state.field });
  };

  if (SUPPORTED) {
    applyShortcutRegistration({
      label: 'live-control',
      displayLabelKey: 'app.chat.liveControl.title',
      requestedShortcut: LIVE_CONTROL_SHORTCUT,
      currentShortcut: '',
      callback: summon,
    });
  }

  // Stella's own windows on this Mac only: never a View, a web page, a task or another device.
  const own = <A extends unknown[], R>(run: (...args: A) => R) =>
    (caller: Caller, ...args: A): R => {
      if (caller.sender !== options.window.contents && caller.sender !== options.getOverlay()?.getWebContents() && caller.sender !== options.getMainContents()) {
        throw new Error('Live control answers only Stella’s own windows.');
      }
      return run(...args);
    };

  return {
    dispose: async () => {
      await session.close();
      options.window.destroy();
    },
    api: {
      liveControl: {
        status: fromWindow(own(() => session.status())),
        open: fromWindow(own(open)),
        close: fromWindow(own(close)),
        accept: notifyFromWindow(own(() => session.accept())),
        hear: notifyFromWindow(own((heard: LiveHeard) => session.hear(heard))),
        canJudge: fromWindow(own(() => {
          const dir = options.getDataDir();
          return !!dir && !!getLocalLlmCredential(dir, 'openrouter')?.trim();
        })),
        judge: fromWindow(own(async (data: { state: string; questions: unknown }) => {
          const dir = options.getDataDir();
          return dir ? judgeTurn(dir, data?.state, data?.questions) : null;
        })),
        usesMuse: fromWindow(own(() => process.env.RUNE_LIVE_MUSE === '1')),
        canHear: fromWindow(own(async () => (await ears?.ready()) ?? false)),
        words: fromWindow(own(async (pcm: ArrayBuffer | Uint8Array) => (await ears?.words(pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm))) ?? null)),
        tracing: fromWindow(own(() => !!log)),
        trace: notifyFromWindow(own((entry: Record<string, unknown>) => log?.write(entry))),
        anticipate: notifyFromWindow(own((text: string, sure?: boolean) => session.anticipate(text, sure === true))),
        listening: notifyFromWindow(own(() => session.listening())),
        set: notifyFromWindow(own((patch: { muted?: boolean; mic?: boolean; field?: boolean; logging?: boolean }) => {
          if (patch.logging !== undefined) {
            if (!log) return;
            log.set(patch.logging);
          }
          session.set(patch);
        })),
        fail: notifyFromWindow(own((problem: string) => session.fail(problem))),
        clearMarks: notifyFromWindow(own(() => session.clear())),
        setInteractive: notifyFromWindow(own((on: boolean) => options.window.setInteractive(on))),
        setHot: notifyFromWindow(own((areas: LiveRect[]) => options.window.setHot(areas))),
        setTyping: notifyFromWindow(own((on: boolean) => options.window.setTyping(on))),
        setOrb: notifyFromWindow(own((fraction: number) => {
          options.window.setOrb(fraction);
          session.moved();
        })),
        onChanged: subscribe(liveControlChanged),
      },
    },
  };
};