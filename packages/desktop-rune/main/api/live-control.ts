import type { LiveState } from '@stella/contracts/desktop/live-control';
import type { RuntimeOneShotCompletionRequest } from '@stella/contracts/protocol';
import { powerMonitor, type BrowserWindow } from '../../host/platform/index.ts';
import { createLiveControl } from '../services/live-control/controller.js';
import { hasMacPermission, requestMacPermission } from '../utils/macos-permissions.js';
import { fromWindow, subscribe, type Caller } from './define.js';
import { liveControlChanged } from './events.js';

type Runner = {
  runOneShotCompletion(request: RuntimeOneShotCompletionRequest): Promise<{ text: string }>;
  cancelOneShotCompletion(request: { requestId: string }): Promise<unknown>;
};

export const createLiveControlApi = (options: {
  getDataDir: () => string | null;
  getFullWindow: () => BrowserWindow | null;
  getRunner: () => Runner | null;
}) => {
  let owner: BrowserWindow | undefined;
  let permissionRequest = 0;
  const visible = () => !!owner && owner === options.getFullWindow() && !owner.isDestroyed() && owner.isVisible();
  const changed = (state: LiveState) => {
    if (owner && !owner.isDestroyed()) liveControlChanged.send(owner.webContents, state);
  };
  const session = createLiveControl({
    changed,
    getDataDir: options.getDataDir,
    available: visible,
    complete: async (systemPrompt, userText, signal) => {
      signal.throwIfAborted();
      const runner = options.getRunner();
      if (!runner) throw new Error('Stella isn’t ready yet.');
      const requestId = crypto.randomUUID();
      const cancel = () => { void runner.cancelOneShotCompletion({ requestId }).catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await runner.runOneShotCompletion({
          agentType: 'general', systemPrompt, userText, requestId, reasoningEffort: 'low',
          maxOutputTokens: 180, allowTrial: true,
        });
        return result.text;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  });
  const end = () => {
    ++permissionRequest;
    owner?.off('hide', end);
    owner?.off('closed', end);
    owner?.off('minimize', end);
    owner?.webContents.off('did-finish-load', end);
    powerMonitor.off('lock-screen', end);
    powerMonitor.off('suspend', end);
    const cleanup = session.dispose();
    owner = undefined;
    return cleanup;
  };
  // Never expose the window chooser, control capability, or confirmation
  // tickets to a View, companion, task, web origin or another device.
  function local(caller: Caller) {
    const full = options.getFullWindow();
    if (process.platform !== 'darwin' || !full || full.isDestroyed() || full.webContents !== caller.sender) {
      throw new Error('Use Live control from Stella’s main window on this Mac.');
    }
    if (owner !== full) {
      if (owner) void end();
      owner = full;
      owner.on('hide', end);
      owner.on('closed', end);
      owner.on('minimize', end);
      owner.webContents.on('did-finish-load', end);
      powerMonitor.on('lock-screen', end);
      powerMonitor.on('suspend', end);
    }
    return session;
  }
  return {
    dispose: end,
    api: { liveControl: {
      windows: fromWindow(async (caller) => {
        local(caller);
        const request = ++permissionRequest;
        if (!hasMacPermission('accessibility') && !(await requestMacPermission('accessibility')).granted) {
          throw new Error('Allow Stella in System Settings → Privacy & Security → Accessibility, then refresh.');
        }
        if (request !== permissionRequest || !visible()) return [];
        return session.windows();
      }),
      listen: fromWindow((caller, data: { windowId: number }) => local(caller).listen(data?.windowId)),
      unlisten: fromWindow((caller, data: { lease: string }) => local(caller).unlisten(data?.lease)),
      direct: fromWindow((caller, data: { windowId: number; direction: string; fireworks?: boolean; voiceLease?: string }) =>
        local(caller).direct(data?.windowId, data?.direction, data?.fireworks === true, data?.voiceLease)),
      confirm: fromWindow((caller, data: { ticket: string }) => local(caller).confirm(data?.ticket)),
      pause: fromWindow(caller => local(caller).pause()),
      stop: fromWindow(caller => {
        ++permissionRequest;
        return local(caller).stop();
      }),
      status: fromWindow(caller => local(caller).status()),
      onChanged: subscribe(liveControlChanged),
    } },
  };
};
