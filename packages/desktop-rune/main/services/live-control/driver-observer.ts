import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import type { ListWindowsPayload, SnapshotDocument } from '@stella/node-shared/computer-use/mac-ax';
import { resolveNativeHelperPath } from '../../native-helper-path.js';
import { LiveDriverError, requireCurrent } from './driver-safety.js';
import { currentWindowId } from './driver-ax.js';

// Read-only subset of the desktop_automation v2 socket protocol. Never send
// action commands: some native failure paths take diagnostic screenshots even
// with screenshotPolicy=never, and fill can fall back to synthetic keystrokes.
export function openObserver() {
  const helper = process.platform === 'darwin' && resolveNativeHelperPath('desktop_automation');
  if (!helper) throw new LiveDriverError('unavailable');
  // mkdtemp creates a private 0700 directory. Keep sockaddr_un under 104 bytes.
  const dir = mkdtempSync('/tmp/stella-live-');
  const socketPath = `${dir}/ax.sock`;
  const path = `${dir}/state`;
  const start = () => {
    try {
      return Bun.spawn([helper, 'daemon', '--socket-path', socketPath, '--pid-file', `${dir}/pid`], {
        // Foundation's atomic writes need the parent's scoped temporary directory.
        env: {
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          DIRHELPER_USER_DIR_SUFFIX: process.env.DIRHELPER_USER_DIR_SUFFIX,
          STELLA_COMPUTER_STATE_DIR: dir,
          STELLA_COMPUTER_SESSION: 'live',
          STELLA_PARENT_PID: String(process.pid),
        },
        stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      });
    } catch {
      rmSync(dir, { recursive: true, force: true });
      throw new LiveDriverError('unavailable');
    }
  };
  const child = start();
  let closed: Promise<void> | undefined;
  const close = () => {
    if (!closed) {
      // No shutdown protocol. SIGTERM queues on the same main thread as
      // potentially stalled AX reads. Stop our own helper before purging.
      if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL');
      closed = child.exited.then(() => rmSync(dir, { recursive: true, force: true }));
    }
    return closed;
  };

  let seq = 0;
  let alternate = false;
  const request = async <T>(target?: { pid: number; windowId: number; signal: AbortSignal }): Promise<T> => {
    const { pid, signal } = target ?? {};
    const abort = () => { void close(); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const deadline = performance.now() + 4000;
      while (!existsSync(socketPath)) {
        signal?.throwIfAborted();
        if (closed || child.exitCode != null || child.signalCode || performance.now() >= deadline) {
          throw new LiveDriverError('unavailable');
        }
        await Bun.sleep(10);
      }
      signal?.throwIfAborted();
      if (closed) throw new LiveDriverError('unavailable');
      const id = ++seq;
      // With an identical budget the helper can reuse a two-second cache,
      // even in apps missing AX notifications. Force a real walk without
      // accumulating cache entries keyed by a different path on every tick.
      if (pid) alternate = !alternate;
      const operation = pid ? {
        type: 'snapshot', target: { pid },
        state: { path, screenshotPolicy: 'never', inlineScreenshot: false, raise: false, maxNodes: alternate ? 1500 : 1501 },
      } : { type: 'list_windows' };
      const payload = JSON.stringify({ schemaVersion: 2, protocolVersion: 2, seq: id, operation });
      const raw = await new Promise<Buffer>((resolve, reject) => {
        const socket = createConnection(socketPath);
        const chunks: Buffer[] = [];
        const fail = () => { socket.destroy(); reject(new LiveDriverError('unavailable')); };
        const timer = setTimeout(fail, 5000);
        socket.once('close', () => { clearTimeout(timer); reject(new LiveDriverError('unavailable')); });
        socket.once('error', fail);
        socket.once('connect', () => {
          try {
            // This helper's snapshot selector is PID-only. Check the native
            // window after startup and immediately before authorizing a walk.
            signal?.throwIfAborted();
            if (target) requireCurrent(currentWindowId(target.pid) === target.windowId);
            requireCurrent(!closed);
            socket.write(`${payload}\n`);
          } catch (error) {
            reject(error);
            socket.destroy();
          }
        });
        socket.on('data', chunk => {
          if (socket.bytesRead > 16 * 1024 * 1024) fail();
          else chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        socket.once('end', () => resolve(Buffer.concat(chunks)));
      });
      if (pid) rmSync(path, { force: true });
      signal?.throwIfAborted();
      const result = JSON.parse(raw.toString('utf8'));
      if (closed || result.seq !== id || result.schemaVersion !== 2 || result.protocolVersion !== 2 ||
          result.status !== 0 || !result.ok || !result.result?.ok) throw new LiveDriverError('unavailable');
      return result.result;
    } catch (error) {
      await close();
      signal?.throwIfAborted();
      if (error instanceof LiveDriverError) throw error;
      throw new LiveDriverError('unavailable');
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  };
  return {
    alive: () => !closed && child.exitCode == null && !child.signalCode,
    windows: () => request<ListWindowsPayload>(),
    snapshot: (pid: number, windowId: number, signal: AbortSignal) => request<SnapshotDocument>({ pid, windowId, signal }),
    close,
  };
}
