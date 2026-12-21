import type { LiveState, LiveWindow } from '@stella/contracts/desktop/live-control';
import { setTimeout as delay } from 'node:timers/promises';
import { createLiveDriver, LiveDriverError } from './driver.js';
import { createFireworksCompletion, FireworksError } from './fireworks.js';
import { planNext, type PlanInput } from './planner.js';
import { directSteps, plannerControls, resolveDirect, reviewAction, unsafeDirection } from './policy.js';
import { watchInput } from './takeover.js';
import type { Action, Frame } from './types.js';

type Options = {
  getDataDir: () => string | null;
  changed: (state: LiveState) => void;
  available: () => boolean;
  complete: PlanInput['complete'];
};

type Run = {
  complete: PlanInput['complete'];
  window: LiveWindow;
  direction: string;
  abort: AbortController;
  input: ReturnType<typeof watchInput>;
  approval?: { ticket: string; accept: () => void };
};

const initial: LiveState = { revision: 0, phase: 'idle', message: '', actions: 0 };
const unavailable = 'Live control isn’t available for that window. Choose it again.';
const unchanged = 'I didn’t see a change. Check the window before continuing.';
const expired = 'The window changed. Give the direction again.';

export function createLiveControl(options: Options) {
  const driver = createLiveDriver();
  let state = initial;
  let windows: LiveWindow[] = [];
  let selection = 0;
  let active: Run | undefined;
  let listening: {
    lease: string;
    windowId: number;
    input: ReturnType<typeof watchInput>;
    timer: ReturnType<typeof setInterval>;
  } | undefined;
  const unlisten = (lease?: string) => {
    if (!listening || (lease !== undefined && lease !== listening.lease)) return;
    clearInterval(listening.timer);
    listening.input.close();
    listening = undefined;
  };
  let serial = Promise.resolve();
  let idle: ReturnType<typeof setTimeout> | undefined;
  // Keep the read-only helper warm between directions in the same window.
  // No idle observations. Stop, pause, error or reselect purges it immediately.
  const cool = () => {
    clearTimeout(idle);
    idle = setTimeout(() => { if (!active) void queue(() => driver.reset()); }, 15_000);
  };
  // Only one helper read or dispatch at a time. Stop never waits for the
  // queue; it revokes the run's authority before queuing cleanup.
  const queue = <T>(work: () => Promise<T>) => {
    const task = serial.then(work);
    serial = task.then(() => {}, () => {});
    return task;
  };
  const emit = (patch: Partial<LiveState>) => {
    state = { ...state, approval: undefined, takenOver: undefined, ...patch, revision: state.revision + 1 };
    options.changed(state);
    return state;
  };
  const cancel = () => {
    const old = active;
    active = undefined;
    clearTimeout(idle);
    old?.abort.abort();
  };
  const pause = (message = 'Paused. Give a new direction to continue.', takenOver = false) => {
    cancel();
    if (takenOver) unlisten();
    void queue(() => driver.reset());
    return emit({ phase: 'paused', message, takenOver });
  };
  const stop = () => {
    cancel();
    unlisten();
    ++selection;
    windows = [];
    void queue(() => driver.close());
    return emit({ ...initial, window: undefined, latencyMs: undefined });
  };
  // A spoken direction may arrive well after the person starts speaking.
  // Track takeover from the moment the mic opens, including between turns,
  // and reject finals delivered after the mic or target has changed.
  const listen = (windowId: number) => {
    unlisten();
    if (!options.available() || !windows.some(w => w.id === windowId)) throw new Error(unavailable);
    const input = watchInput();
    const lease = crypto.randomUUID();
    const timer = setInterval(() => {
      if (listening?.lease !== lease || active?.approval) return;
      if (!options.available() || input.changed()) pause('You took over. Give a new direction to continue.', true);
    }, 20);
    listening = { windowId, input, lease, timer };
    return lease;
  };
  function guard(run: Run) {
    run.abort.signal.throwIfAborted();
    if (!options.available() || run.input.changed()) pause('You took over. Give a new direction to continue.', true);
    run.abort.signal.throwIfAborted();
  }
  async function observe(run: Run) {
    guard(run);
    const frame = await driver.observe(run.window, run.abort.signal);
    guard(run);
    if (frame.window.id !== run.window.id) throw new LiveDriverError('stale');
    return frame;
  }
  async function waitForChange(run: Run, frame: Frame, budget: number) {
    const limit = performance.now() + budget;
    do {
      await delay(45, undefined, { signal: run.abort.signal });
      const next = await observe(run);
      if (next.stamp !== frame.stamp) return next;
    } while (performance.now() < limit);
    return null;
  }

  // Keep observing in parallel with reasoning. A changed window invalidates
  // the entire answer, not just the index the model picked. Don't let a
  // stalled model or a late cancellation hold the next user direction up.
  async function decide(run: Run, frame: Frame, history: string[]) {
    const planning = new AbortController();
    const signal = AbortSignal.any([run.abort.signal, planning.signal]);
    const controls = plannerControls(frame, run.direction);
    const result = planNext({ direction: run.direction, controls, history, signal, complete: run.complete })
      .then(plan => ({ plan }), (error: unknown) => ({ error }));
    try {
      while (true) {
        const answer = await Promise.race([result, delay(100, null, { signal })]);
        guard(run);
        if (answer) {
          if ('error' in answer) {
            if (answer.error instanceof FireworksError) throw answer.error;
            return { kind: 'stuck' as const };
          }
          return answer.plan;
        }
        const next = await observe(run);
        if (next.stamp !== frame.stamp) return { kind: 'changed' as const, frame: next };
      }
    } finally {
      planning.abort();
    }
  }

  async function authorize(run: Run, description: string) {
    const ticket = crypto.randomUUID();
    const { signal } = run.abort;
    const accepted = new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      run.approval = { ticket, accept: () => {
        signal.removeEventListener('abort', abort);
        run.approval = undefined;
        // Pointer movement to this exact approval is not a takeover. Re-arm
        // synchronously, before awaiting the mandatory fresh observation.
        run.input.arm();
        listening?.input.arm();
        emit({ phase: 'watching', message: 'Checking the window…' });
        resolve();
      } };
    });
    emit({ phase: 'confirm', message: 'Allow this action?', approval: { ticket, description } });
    const timer = setTimeout(() => { if (active === run) pause('Confirmation expired.'); }, 30_000);
    try { await accepted; } finally { clearTimeout(timer); }
  }

  async function follow(run: Run, started: number) {
    const steps = directSteps(run.direction);
    const history: string[] = [];
    const seen = new Set<string>();
    let requests = 0;
    let frame = await observe(run);
    let reactionStart = started;
    while (history.length < 12) {
      guard(run);
      let action: Action;
      if (steps) {
        const step = steps[history.length];
        let match = resolveDirect(step, frame);
        const until = performance.now() + 5000;
        while (match === 'missing' && performance.now() < until) {
          const next = await waitForChange(run, frame, until - performance.now());
          if (!next) break;
          frame = next;
          reactionStart = performance.now();
          match = resolveDirect(step, frame);
        }
        if (match === 'missing') return pause('I couldn’t find that control. Try its exact name.');
        if (match === 'ambiguous') return pause('More than one control matches. Please choose it yourself.');
        action = match;
      } else {
        if (++requests > 12) return pause('Please check progress before continuing.');
        const result = await decide(run, frame, history);
        guard(run);
        switch (result.kind) {
          case 'changed': frame = result.frame; continue;
          case 'wait': {
            const next = await waitForChange(run, frame, 5000);
            if (!next) return pause(unchanged);
            frame = next;
            continue;
          }
          case 'done': return emit({ phase: 'done', message: 'Ready for another direction.' });
          case 'stuck': return pause('I couldn’t plan that. Try naming a button or field.');
          default: action = result;
        }
      }
      const review = reviewAction(frame, action, run.direction, !!steps);
      if (!review) return pause('I can’t safely do that here. Please take over.');
      const fingerprint = `${frame.stamp}:${JSON.stringify(action)}`;
      if (seen.has(fingerprint)) return pause(unchanged);
      seen.add(fingerprint);
      if (review.confirm) {
        await authorize(run, review.description);
        reactionStart = performance.now();
        const fresh = await observe(run);
        if (fresh.stamp !== frame.stamp) return pause(expired);
        frame = fresh;
      }
      guard(run);
      emit({ phase: 'acting', message: review.description });
      await driver.act(frame, action, run.abort.signal, () => guard(run));
      guard(run);
      const elapsed = Math.round(performance.now() - reactionStart);
      const label = plannerControls(frame, run.direction).find(c => c.id === action.id)?.label;
      history.push(`${review.history}${label ? ` ${JSON.stringify(label)}` : ''}`);
      emit({ phase: 'watching', actions: history.length, latencyMs: elapsed, message: 'Checking the result…' });
      const next = await waitForChange(run, frame, 1600);
      if (!next) return pause(unchanged);
      if (steps && steps.length === history.length) return emit({ phase: 'done', message: 'Ready for another direction.' });
      frame = next;
      reactionStart = performance.now();
    }
    return pause('Please check progress before continuing.');
  }

  const direct = (windowId: number, raw: string, fireworks: boolean, voiceLease?: string) => {
    if (voiceLease !== undefined) {
      if (!listening || listening.lease !== voiceLease || listening.windowId !== windowId) return state;
      if (listening.input.changed()) return pause('You took over. Give a new direction to continue.', true);
    } else unlisten();
    cancel();
    const window = windows.find(w => w.id === windowId);
    state = { ...state, window, actions: 0, latencyMs: undefined };
    const direction = typeof raw === 'string' ? raw.trim() : '';
    if (/^(?:stop|pause|cancel|wait|hold on|never mind|nevermind|take over)[.!?]*$/i.test(direction)) return pause();
    if (!window || !options.available()) return pause(unavailable);
    if (!direction || direction.length > 600 || unsafeDirection(direction)) return pause('Use a short direction without private information.');
    const dataDir = options.getDataDir();
    if (fireworks && !dataDir) return pause('Fireworks is unavailable on this Mac.');
    const complete = fireworks && dataDir ? createFireworksCompletion(dataDir) : options.complete;
    const started = performance.now();
    let input: Run['input'];
    try { input = watchInput(); } catch { return pause('I couldn’t check for takeover. Please take over yourself.'); }
    const run: Run = { window, direction, input, complete, abort: new AbortController() };
    active = run;
    const timer = setInterval(() => {
      if (active !== run) return;
      if (performance.now() - started >= 90_000) pause('Session timed out.');
      else if (!options.available() || (!run.approval && input.changed())) pause('You took over. Give a new direction to continue.', true);
    }, 20);
    void queue(async () => {
      try { await follow(run, started); }
      catch (error) {
        if (active === run) emit({ phase: 'error', message: error instanceof LiveDriverError || error instanceof FireworksError ? error.message : unavailable });
      } finally {
        if (active === run) active = undefined;
        clearInterval(timer);
        input.close();
        if (!run.abort.signal.aborted && state.phase === 'done') cool();
        else await driver.reset();
      }
    });
    return emit({ phase: 'watching', message: 'Watching for the next step…', actions: 0, window, latencyMs: undefined });
  };
  return {
    listen,
    unlisten,
    windows: () => {
      const request = ++selection;
      unlisten();
      if (active) pause();
      windows = [];
      clearTimeout(idle);
      return queue(async () => {
        try {
          await driver.reset();
          if (request !== selection || !options.available()) return [];
          const choices = await driver.windows();
          if (request !== selection || !options.available()) return [];
          windows = choices;
          cool();
          return windows;
        }
        catch { windows = []; await driver.reset(); throw new Error(unavailable); }
      });
    },
    direct,
    status: () => state,
    confirm: (ticket: string) => {
      if (active?.approval && active.approval.ticket === ticket) active.approval.accept();
      return state;
    },
    pause: () => pause(),
    stop,
    dispose: () => { stop(); return serial; },
  };
}
