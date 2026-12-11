import {
  CONTAINER_TARIFF,
  TARIFF_VERSION,
  containerCostMicroCents,
  type CostEntry,
  type CostOutcome,
} from "@stella/contracts/billing-tariffs";
import type { StellaUsageLimit } from "@stella/contracts/stella-usage-limit";
import { INSTANCE_TIERS, type InstanceSize } from "./instance-size.js";

export const METER_TICK_MS = 60_000;
export const METER_SETTLE_EVERY_MS = 5 * 60_000;
const HOLD_MS = 15 * 60_000;
const MINIMUM_HOLD_MS = 2 * 60_000;
const HOLD_TTL_MS = 20 * 60_000;

/**
 * One interval exactly as it is sent to the owner's ledger. It is stored before it is sent and resent unchanged
 * under its receipt until the owner answers; only then does the meter advance, to its `through`.
 */
export type MeterCharge = {
  through: number;
  cpuUsec?: number;
  final: boolean;
  outcome: CostOutcome;
  receiptId: string;
  chargeMicroCents: number;
  cost: CostEntry;
};

export type ContainerMeter = {
  owner: string;
  size: InstanceSize;
  run: string;
  startedAt: number;
  settledThrough: number;
  seq: number;
  cpuUsec?: number;
  lastSeenAt: number;
  /** A spare nobody has adopted yet: Stella pays for it, recorded on the owner's ledger as `container_spare`. */
  absorbed?: true;
  /**
   * "requesting": the hold under this run's id has been asked for and may or may not exist; closing it cancels the id
   * so a late grant is refused. "reserved": the allowance is held but no container has started, so closing it charges
   * nothing. Chargeable time starts when the container's start begins (absent on records written before phases
   * existed: running).
   */
  phase?: "requesting" | "reserved";
  /** The interval under `seq` that was sent and not yet answered (absent on records written before the journal). */
  pending?: MeterCharge;
};

export const meterReservationId = (meter: Pick<ContainerMeter, "run">): string => `container:${meter.run}`;

/** A meter whose VM never started: closing it charges nothing. */
export const meterNeverStarted = (meter: Pick<ContainerMeter, "phase">): boolean =>
  meter.phase === "requesting" || meter.phase === "reserved";

const tier = (size: InstanceSize) => {
  const { memoryBytes, diskBytes, vCpu } = INSTANCE_TIERS[size];
  return { memoryGib: memoryBytes / 1024 ** 3, diskGb: diskBytes / 1000 ** 3, vcpu: vCpu };
};

export const containerHold = (size: InstanceSize, now: number) => {
  const { memoryGib, diskGb, vcpu } = tier(size);
  const cost = (ms: number) =>
    containerCostMicroCents({ seconds: ms / 1000, memoryGib, diskGb, vcpu, activeVcpuSeconds: (ms / 1000) * vcpu });
  return {
    microCents: cost(HOLD_MS),
    minimumMicroCents: cost(MINIMUM_HOLD_MS),
    expiresAt: now + HOLD_TTL_MS,
    category: "container",
  };
};

const meterInterval = (
  meter: ContainerMeter,
  until: number,
  cpuUsec: number | undefined,
  outcome: CostOutcome,
): { receiptId: string; chargeMicroCents: number; cost: CostEntry } => {
  const seconds = Math.max(0, (until - meter.settledThrough) / 1000);
  const { memoryGib, diskGb, vcpu } = tier(meter.size);
  const measured =
    cpuUsec !== undefined && meter.cpuUsec !== undefined
      ? Math.min(seconds * vcpu, Math.max(0, (cpuUsec >= meter.cpuUsec ? cpuUsec - meter.cpuUsec : cpuUsec) / 1e6))
      : undefined;
  const cpuSeconds = measured ?? seconds * vcpu * CONTAINER_TARIFF.estimatedCpuUtilization;
  const microCents = containerCostMicroCents({ seconds, memoryGib, diskGb, vcpu, activeVcpuSeconds: cpuSeconds });
  const receiptId = `${meterReservationId(meter)}:${meter.seq}`;
  return {
    receiptId,
    chargeMicroCents: meter.absorbed ? 0 : microCents,
    cost: {
      id: receiptId,
      category: meter.absorbed ? "container_spare" : "container",
      provider: "cloudflare",
      sku: INSTANCE_TIERS[meter.size].instanceType,
      quantity: {
        seconds: Math.round(seconds * 1000) / 1000,
        memoryGib,
        diskGb,
        cpuSeconds: Math.round(cpuSeconds * 1000) / 1000,
      },
      providerCostMicroCents: microCents,
      basis: measured === undefined ? "estimated" : "actual",
      outcome,
      tariffVersion: TARIFF_VERSION,
    },
  };
};

export const journalCharge = (
  meter: ContainerMeter,
  through: number,
  cpuUsec: number | undefined,
  outcome: CostOutcome,
  final: boolean,
): MeterCharge => {
  const until = Math.max(meter.settledThrough, through);
  const { receiptId, chargeMicroCents, cost } = meterInterval(meter, until, cpuUsec, outcome);
  return { through: until, ...(cpuUsec === undefined ? {} : { cpuUsec }), final, outcome, receiptId, chargeMicroCents, cost };
};

/** The meter after the owner answered its pending interval: the next interval starts where that one ended. */
export const advancedMeter = (meter: ContainerMeter, charge: MeterCharge): ContainerMeter => {
  const { pending: _answered, cpuUsec: _previous, ...rest } = meter;
  return {
    ...rest,
    settledThrough: charge.through,
    seq: meter.seq + 1,
    ...(charge.cpuUsec === undefined ? {} : { cpuUsec: charge.cpuUsec }),
  };
};

export const chargeRequest = (meter: ContainerMeter, charge: MeterCharge) => ({
  receiptId: charge.receiptId,
  chargeMicroCents: charge.chargeMicroCents,
  cost: charge.cost,
  ...(meter.absorbed ? {} : { reservationId: meterReservationId(meter), ...(charge.final ? { release: true } : {}) }),
});

// Busy CPU of the container's VM since boot, from the first line of
// /proc/stat (user nice system idle iowait irq softirq steal ...), in USER_HZ
// ticks of 10 ms. Steal is time the host took, not the container's use.
export const CPU_READ_COMMAND = ["head", "-n", "1", "/proc/stat"];

export const parseCpuUsec = (stdout: string): number | undefined => {
  const fields = stdout.trim().split(/\s+/u);
  if (fields[0] !== "cpu" || fields.length < 8) return undefined;
  const ticks = fields.slice(1, 8).map(Number);
  if (ticks.some((value) => !Number.isFinite(value) || value < 0)) return undefined;
  const [user, nice, system, , , irq, softirq] = ticks as [number, number, number, number, number, number, number];
  return (user + nice + system + irq + softirq) * 10_000;
};

const BUDGET_ERROR_TAG = "[stella-budget] ";

export const containerBudgetError = (message: string): Error => new Error(`${BUDGET_ERROR_TAG}${message}`);

export const containerBudgetMessage = (error: unknown): string | null => {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const at = text.indexOf(BUDGET_ERROR_TAG);
  return at < 0 ? null : text.slice(at + BUDGET_ERROR_TAG.length);
};

export const CONTAINER_BUDGET_MESSAGE =
  "Your Stella budget doesn't have enough left to keep a cloud workspace running. Add credit or upgrade to keep going, or wait until it resets.";

export const refusalMessage = (reservation: {
  message?: string;
  usageLimit?: StellaUsageLimit;
}): string => reservation.usageLimit?.message || reservation.message || CONTAINER_BUDGET_MESSAGE;
