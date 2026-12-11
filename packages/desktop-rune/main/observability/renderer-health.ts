import { readFileSync } from "node:fs";
import { steadyNow } from "@stella/contracts/server-clock";
import { app, type WebContents } from "../../host/platform/index.ts";
import { currentHostScope } from "../../host/kernel/host-scope.ts";
import { resolveBundleFrames } from "../source/bundle-stacks.js";
import { rendererCacheDir } from "../source/renderer-protocol.js";
import { getMainLogger } from "./main-logger.js";

const SAMPLE_MS = 2_000;
const STALL_MS = 5_000;
const SLOW_PROBE_MS = 1_000;
const BUSY_CPU_PERCENT = 85;
const BUSY_AFTER_MS = 30_000;
const SUMMARY_MS = 5 * 60_000;
const STACK_TIMEOUT_MS = 2_000;
const HISTORY = 30;

type Sample = {
  at: number;
  cpu: number;
  memMb: number;
  gpuCpu: number;
  focused: boolean;
  visible: boolean;
};

const round = (value: number, digits = 0) => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

const healthPollEnabled = (): boolean =>
  process.env.STELLA_RUNE_HEALTH_POLL === "1";

const readLinuxPssMb = (): { pssMb: number; swapPssMb: number; privateMb: number } | null => {
  if (process.platform !== "linux") return null;
  try {
    const text = readFileSync("/proc/self/smaps_rollup", "utf8");
    const kb = (label: string) => {
      const m = new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(text);
      return m ? Number(m[1]) : 0;
    };
    return {
      pssMb: round(kb("Pss") / 1024),
      swapPssMb: round(kb("SwapPss") / 1024),
      privateMb: round((kb("Private_Clean") + kb("Private_Dirty")) / 1024),
    };
  } catch {
    return null;
  }
};

export type RendererHealthSnapshot = Record<string, unknown>;

export class RendererHealthMonitor {
  private contents: WebContents | null = null;
  private pid = 0;
  private inProcess = false;
  private timer: NodeJS.Timeout | null = null;
  private disposeRegistered = false;
  // Bounded ring buffer of recent samples (no O(N) Array.shift).
  private samples: Array<Sample | undefined> = [];
  private sampleHead = 0;
  private sampleCount = 0;
  // percentCPUUsage is divided by the core count on Linux, so a renderer
  // pegging one core reads ~3% on a 32-core machine; deltas don't lie.
  private cpuSeconds = new Map<number, { at: number; total: number }>();
  private probeSentAt = 0;
  private probeSeq = 0;
  private lastAnswerAt = 0;
  private lastProbeMs = 0;
  private lastTickAt = 0;
  private stallLogged = false;
  private busySince = 0;
  private busyLogged = false;
  private summaryStartedAt = steadyNow();
  private summaryProbeMax = 0;
  private summarySlowProbes = 0;
  private summaryStalls = 0;
  private summarySampleCount = 0;
  private summaryCpuSum = 0;
  private summaryCpuMax = 0;
  private summaryGpuCpuSum = 0;
  private summaryMemMax = 0;

  constructor(
    private readonly describeWindow: () => {
      focused: boolean;
      visible: boolean;
    },
  ) {}

  attach(contents: WebContents) {
    if (this.contents === contents) return;
    this.detach();
    this.contents = contents;
    this.resetProbe();
    if (!this.disposeRegistered) {
      this.disposeRegistered = true;
      currentHostScope()?.onDispose(() => this.detach());
    }
    let osPid = 0;
    try {
      osPid = contents.getOSProcessId();
    } catch {}
    this.pid = osPid;
    // Desktop Rune runs the app UI in-process in the Bun host (no separate Chromium renderer or GPU
    // process). Polling every 2s with getAppMetrics() + eval("0") would wake the idle host
    // continuously without providing cross-process stall detection; keep polling opt-in via
    // STELLA_RUNE_HEALTH_POLL=1 while still serving accurate on-demand snapshots.
    this.inProcess =
      osPid === process.pid || (osPid === 0 && typeof process.versions.electron !== "string");
    if (!this.inProcess || healthPollEnabled()) {
      this.lastTickAt = steadyNow();
      this.timer = setInterval(() => this.tick(), SAMPLE_MS);
      this.timer.unref?.();
    }
    contents.once("destroyed", () => {
      if (this.contents === contents) this.detach();
    });
  }

  detach() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.contents = null;
  }

  resetProbe() {
    this.probeSeq += 1;
    this.probeSentAt = 0;
    this.lastAnswerAt = steadyNow();
    this.lastTickAt = 0;
    this.stallLogged = false;
    this.busySince = 0;
    this.busyLogged = false;
    this.samples.length = 0;
    this.sampleHead = 0;
    this.sampleCount = 0;
    this.pid = 0;
  }

  private pushSample(sample: Sample) {
    if (this.samples.length < HISTORY) {
      this.samples.push(sample);
      this.sampleCount = this.samples.length;
      return;
    }
    this.samples[this.sampleHead] = sample;
    this.sampleHead = (this.sampleHead + 1) % HISTORY;
    this.sampleCount = HISTORY;
  }

  private lastSample(): Sample | undefined {
    if (this.sampleCount === 0) return undefined;
    if (this.samples.length < HISTORY) return this.samples[this.sampleCount - 1];
    return this.samples[(this.sampleHead + HISTORY - 1) % HISTORY];
  }

  snapshot(): RendererHealthSnapshot {
    const now = steadyNow();
    const last = this.lastSample();
    if (!last) {
      const window = this.describeWindow();
      const memMb = round(process.memoryUsage().rss / 1_048_576);
      const linux = readLinuxPssMb();
      return {
        rendererPid: this.pid || process.pid,
        probeUnansweredMs: 0,
        lastAnswerAgoMs: this.lastAnswerAt ? now - this.lastAnswerAt : undefined,
        lastProbeMs: this.lastProbeMs,
        cpuLast30s: 0,
        cpuMaxLast30s: 0,
        busyForMs: 0,
        memMb,
        ...(linux ?? {}),
        gpuCpuLast30s: 0,
        focused: window.focused,
        visible: window.visible,
      };
    }
    const recentCount = Math.min(15, this.sampleCount);
    let cpuSum = 0;
    let cpuMax = 0;
    let gpuSum = 0;
    const baseIdx =
      this.samples.length < HISTORY
        ? this.sampleCount - recentCount
        : (this.sampleHead + HISTORY - recentCount) % HISTORY;
    for (let i = 0; i < recentCount; i += 1) {
      const s = this.samples[(baseIdx + i) % this.samples.length]!;
      cpuSum += s.cpu;
      if (s.cpu > cpuMax) cpuMax = s.cpu;
      gpuSum += s.gpuCpu;
    }
    return {
      rendererPid: this.pid || undefined,
      probeUnansweredMs: this.probeSentAt ? now - this.probeSentAt : 0,
      lastAnswerAgoMs: this.lastAnswerAt ? now - this.lastAnswerAt : undefined,
      lastProbeMs: this.lastProbeMs,
      cpuLast30s: round(recentCount ? cpuSum / recentCount : 0),
      cpuMaxLast30s: round(cpuMax),
      busyForMs: this.busySince ? now - this.busySince : 0,
      memMb: round(last.memMb),
      gpuCpuLast30s: round(recentCount ? gpuSum / recentCount : 0),
      focused: last.focused,
      visible: last.visible,
    };
  }

  private tick() {
    const contents = this.contents;
    if (!contents || contents.isDestroyed()) return;
    const now = steadyNow();
    this.sampleMetrics(contents, now);
    if (this.inProcess) {
      // Measure real event-loop lag for in-process Rune instead of invoking eval("0").
      // Ignore jumps >= 60 s (system sleep/resume) so waking a laptop doesn't log a false stall.
      if (this.lastTickAt > 0) {
        const lag = Math.max(0, now - this.lastTickAt - SAMPLE_MS);
        this.lastAnswerAt = now;
        if (lag < 60_000) {
          this.lastProbeMs = lag;
          if (lag > this.summaryProbeMax) this.summaryProbeMax = lag;
          if (lag >= SLOW_PROBE_MS) this.summarySlowProbes += 1;
          if (lag >= STALL_MS) {
            this.summaryStalls += 1;
            getMainLogger()?.error("main.renderer-stall", {
              unansweredMs: lag,
              ...this.snapshot(),
            });
          }
        }
      }
      this.lastTickAt = now;
    } else {
      this.probe(contents, now);
    }
    this.checkBusy(now);
    if (now - this.summaryStartedAt >= SUMMARY_MS) this.logSummary(now);
  }

  private sampleMetrics(contents: WebContents, now: number) {
    let pid = 0;
    try {
      pid = contents.getOSProcessId();
    } catch {
      return;
    }
    if (pid && this.pid && pid !== this.pid) this.resetProbe();
    this.pid = pid;
    let cpu = 0,
      memMb = 0,
      gpuCpu = 0;
    try {
      const percent = (metricPid: number, total: number | undefined) => {
        if (typeof total !== "number") return 0;
        const previous = this.cpuSeconds.get(metricPid);
        this.cpuSeconds.set(metricPid, { at: now, total });
        if (!previous || now <= previous.at) return 0;
        return Math.max(0, ((total - previous.total) * 100_000) / (now - previous.at));
      };
      for (const metric of app.getAppMetrics()) {
        if (metric.pid === pid) {
          cpu = percent(metric.pid, metric.cpu.cumulativeCPUUsage);
          memMb = metric.memory.workingSetSize / 1024;
        } else if (metric.type === "GPU") {
          gpuCpu = percent(metric.pid, metric.cpu.cumulativeCPUUsage);
        }
      }
      if (this.cpuSeconds.size > 8) {
        for (const [k, v] of this.cpuSeconds) {
          if (v.at !== now) this.cpuSeconds.delete(k);
        }
      }
    } catch {
      return;
    }
    const window = this.describeWindow();
    this.pushSample({ at: now, cpu, memMb, gpuCpu, ...window });
    this.summarySampleCount += 1;
    this.summaryCpuSum += cpu;
    if (cpu > this.summaryCpuMax) this.summaryCpuMax = cpu;
    this.summaryGpuCpuSum += gpuCpu;
    if (memMb > this.summaryMemMax) this.summaryMemMax = memMb;
  }

  private probe(contents: WebContents, now: number) {
    if (this.probeSentAt) {
      const waited = now - this.probeSentAt;
      if (waited >= STALL_MS && !this.stallLogged) {
        this.stallLogged = true;
        this.summaryStalls += 1;
        void this.logStall(contents, waited);
      }
      return;
    }
    if (contents.isLoadingMainFrame()) return;
    const frame = contents.mainFrame;
    if (!frame) return;
    const seq = this.probeSeq;
    const sentAt = now;
    this.probeSentAt = sentAt;
    frame
      .executeJavaScript("0")
      .then(
        () => true,
        () => false,
      )
      .then((answered) => {
        if (seq !== this.probeSeq || this.probeSentAt !== sentAt) return;
        if (!answered) {
          this.probeSentAt = 0;
          return;
        }
        const answeredAt = steadyNow();
        const took = answeredAt - sentAt;
        this.probeSentAt = 0;
        this.lastAnswerAt = answeredAt;
        this.lastProbeMs = took;
        this.summaryProbeMax = Math.max(this.summaryProbeMax, took);
        if (took >= SLOW_PROBE_MS) this.summarySlowProbes += 1;
        if (this.stallLogged) {
          this.stallLogged = false;
          getMainLogger()?.warn("main.renderer-stall-ended", {
            stalledMs: took,
            ...this.snapshot(),
          });
        }
      });
  }

  private async logStall(contents: WebContents, waited: number) {
    const logger = getMainLogger();
    logger?.error("main.renderer-stall", {
      unansweredMs: waited,
      ...this.snapshot(),
    });
    const stack = await collectStack(contents);
    if (stack) {
      const inSource = await resolveBundleFrames(stack, rendererCacheDir()).catch(() => stack);
      logger?.error("main.renderer-stall-stack", {
        stack: inSource.replace(/\s*\n\s*/g, " | ").slice(0, 4_000),
      });
    }
  }

  private checkBusy(now: number) {
    const last = this.lastSample();
    if (!last) return;
    if (last.cpu >= BUSY_CPU_PERCENT) {
      if (!this.busySince) this.busySince = now;
      if (!this.busyLogged && now - this.busySince >= BUSY_AFTER_MS) {
        this.busyLogged = true;
        getMainLogger()?.warn("main.renderer-busy", this.snapshot());
      }
      return;
    }
    if (this.busyLogged) {
      getMainLogger()?.warn("main.renderer-busy-ended", {
        busyForMs: now - this.busySince,
        cpu: round(last.cpu),
        focused: last.focused,
        visible: last.visible,
      });
    }
    this.busySince = 0;
    this.busyLogged = false;
  }

  private logSummary(now: number) {
    const last = this.lastSample();
    const count = this.summarySampleCount;
    getMainLogger()?.process("main.renderer-health", {
      periodS: Math.round((now - this.summaryStartedAt) / 1000),
      rendererPid: this.pid || undefined,
      cpuAvg: round(count ? this.summaryCpuSum / count : 0),
      cpuMax: round(this.summaryCpuMax),
      memMb: last ? round(last.memMb) : undefined,
      memMaxMb: round(this.summaryMemMax),
      gpuCpuAvg: round(count ? this.summaryGpuCpuSum / count : 0),
      probeMaxMs: this.summaryProbeMax,
      slowProbes: this.summarySlowProbes,
      stalls: this.summaryStalls,
      focused: last?.focused,
      visible: last?.visible,
    });
    this.summaryStartedAt = now;
    this.summaryProbeMax = 0;
    this.summarySlowProbes = 0;
    this.summaryStalls = 0;
    this.summarySampleCount = 0;
    this.summaryCpuSum = 0;
    this.summaryCpuMax = 0;
    this.summaryGpuCpuSum = 0;
    this.summaryMemMax = 0;
  }
}

/**
 * The JavaScript the renderer is running right now. Needs the page to be
 * served with `Document-Policy: include-js-call-stacks-in-crash-reports`
 * (the renderer protocol sends it); resolves to null when unavailable.
 */
const collectStack = async (contents: WebContents): Promise<string | null> => {
  const frame = contents.mainFrame as unknown as {
    collectJavaScriptCallStack?: () => Promise<string | void>;
  };
  if (typeof frame?.collectJavaScriptCallStack !== "function") return null;
  try {
    const stack = await Promise.race([
      frame.collectJavaScriptCallStack(),
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), STACK_TIMEOUT_MS).unref?.(),
      ),
    ]);
    return typeof stack === "string" && stack.trim() ? stack : null;
  } catch {
    return null;
  }
};
