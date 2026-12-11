import type { ProcessRuntime } from "./process-runtime.js";

export type ManagedResource<TPublic extends Record<string, unknown> = Record<string, never>> = {
  start: () => void;
  stop: () => Promise<void>;
} & TPublic;

export type ManagedResourceConfig<TService> = {
  processRuntime: ProcessRuntime;
  canStart?: () => boolean;
  create: (hooks: { onUnexpectedExit: (error: string) => void }) => TService;
  setup?: (service: TService) => void;
  start: (service: TService) => Promise<void>;
  stop: (service: TService) => Promise<void>;
  onAttempt?: (info: { attempt: number }) => void;
  onStarted?: () => void;
  onRetry?: (info: { attempt: number; delayMs: number; error: string }) => void;
  onError?: (error: string) => void;
  retry?: { baseDelayMs?: number; maxDelayMs?: number; fixedDelayMs?: number };
  oneShot?: boolean;
};

type LaunchHandle = {
  settled: boolean;
  done: Promise<void>;
};

type ResourcePhase<TService> =
  | { kind: "stopped" }
  | { kind: "launching"; service: TService; launch: LaunchHandle }
  | { kind: "running"; service: TService }
  | { kind: "retrying"; service: TService; cancel: () => void }
  | { kind: "completed"; service: TService };

export const createManagedResource = <
  TService,
  TPublic extends Record<string, unknown> = Record<string, never>,
>(
  config: ManagedResourceConfig<TService>,
  extraApi?: (controls: { getService: () => TService | null }) => TPublic,
): ManagedResource<TPublic> => {
  let phase: ResourcePhase<TService> = { kind: "stopped" };
  let retryAttempt = 0;
  let stopping: Promise<void> | null = null;

  const canStillStart = () =>
    !config.processRuntime.isShuttingDown() &&
    (!config.canStart || config.canStart());

  const runStop = async (service: TService) => {
    try {
      await config.stop(service);
    } catch {
      // Teardown errors must not wedge lifecycle transitions.
    }
  };

  /** Runs tracked teardown so `start()` cannot overlap and concurrent `stop()` callers wait. */
  const teardownService = (
    service: TService,
    inFlightLaunch?: LaunchHandle,
  ): Promise<void> => {
    const prev = stopping;
    const pending = (async () => {
      if (prev) await prev;
      const launchWasPending = Boolean(inFlightLaunch && !inFlightLaunch.settled);
      // First stop cancels/unblocks any in-flight `start(service)` or tears down a running service.
      await runStop(service);
      if (inFlightLaunch) {
        await inFlightLaunch.done;
        // If `start(service)` settled after the initial stop (whether resolved or rejected after
        // partially acquiring a child/socket/namespace), perform one final tracked cleanup before
        // `stop()` resolves or a replacement `start()` can run.
        if (launchWasPending) {
          await runStop(service);
        }
      }
    })().finally(() => {
      if (stopping === pending) stopping = null;
    });
    stopping = pending;
    return pending;
  };

  const computeDelay = () => {
    if (config.retry?.fixedDelayMs != null) return config.retry.fixedDelayMs;
    const base = config.retry?.baseDelayMs ?? 1_000;
    const max = config.retry?.maxDelayMs ?? 30_000;
    return Math.min(base * 2 ** Math.max(0, retryAttempt - 1), max);
  };

  const scheduleRetry = (service: TService, error: string) => {
    if (!canStillStart()) {
      phase = { kind: "stopped" };
      retryAttempt = 0;
      void teardownService(service);
      return;
    }
    retryAttempt += 1;
    const delayMs = computeDelay();
    config.onRetry?.({ attempt: retryAttempt, delayMs, error });
    const cancel = config.processRuntime.setManagedTimeout(() => {
      if (phase.kind !== "retrying" || phase.service !== service) return;
      if (!canStillStart()) {
        phase = { kind: "stopped" };
        retryAttempt = 0;
        void teardownService(service);
        return;
      }
      launch(service);
    }, delayMs);
    phase = { kind: "retrying", service, cancel };
  };

  const launch = (service: TService) => {
    config.onAttempt?.({ attempt: retryAttempt });
    let started: Promise<void>;
    try {
      started = config.start(service);
    } catch (err) {
      started = Promise.reject(err);
    }
    const handle: LaunchHandle = { settled: false, done: Promise.resolve() };
    handle.done = started.then(
      () => {
        handle.settled = true;
        if (phase.kind !== "launching" || phase.launch !== handle) {
          // `stop()` is already tracking this launch handle and will run final cleanup.
          return;
        }
        if (config.processRuntime.isShuttingDown()) {
          phase = { kind: "stopped" };
          retryAttempt = 0;
          void teardownService(service);
          return;
        }
        retryAttempt = 0;
        phase = config.oneShot
          ? { kind: "completed", service }
          : { kind: "running", service };
        config.onStarted?.();
      },
      (err: unknown) => {
        handle.settled = true;
        if (phase.kind !== "launching" || phase.launch !== handle) {
          // `stop()` is already tracking this launch handle and will run final cleanup.
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        config.onError?.(msg);
        scheduleRetry(service, msg);
      },
    );
    phase = { kind: "launching", service, launch: handle };
  };

  const create = () => {
    const service: TService = config.create({
      onUnexpectedExit: (error) => {
        if (phase.kind !== "running" || phase.service !== service) return;
        scheduleRetry(service, error);
      },
    });
    config.setup?.(service);
    return service;
  };

  const publicExtra =
    extraApi?.({
      getService: () =>
        phase.kind === "launching" ||
        phase.kind === "running" ||
        phase.kind === "completed"
          ? phase.service
          : null,
    }) ?? ({} as TPublic);

  return {
    start: () => {
      if (phase.kind !== "stopped" || stopping !== null || !canStillStart()) {
        return;
      }
      launch(create());
    },
    stop: async () => {
      const current = phase;
      phase = { kind: "stopped" };
      retryAttempt = 0;
      if (current.kind === "stopped") {
        if (stopping) await stopping;
        return;
      }
      if (current.kind === "retrying") current.cancel();
      await teardownService(
        current.service,
        current.kind === "launching" ? current.launch : undefined,
      );
    },
    ...publicExtra,
  };
};
