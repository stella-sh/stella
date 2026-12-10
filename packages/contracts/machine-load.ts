/**
 * How loaded a computer is and how much disk it has free, as it reports with its presence, so whoever places
 * work (Stella, a lead picking where a helper runs) can see a busy or nearly full computer before sending more.
 *
 * Computers send coarse values and only when one moves to another band (see `machineLoadChanged`), so the device
 * list text that carries them changes rarely.
 */
export type MachineLoad = {
  /** Load average over the last minute, rounded. */
  load: number;
  /** Logical CPU cores. */
  cores: number;
  /** Free disk space where Stella keeps its data, in GB (rounded to its band). */
  diskFreeGb: number;
};

const isNumberIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

export const machineLoadOf = (reported: unknown): MachineLoad | undefined => {
  if (typeof reported !== "object" || reported === null || Array.isArray(reported)) return undefined;
  const { load, cores, diskFreeGb } = reported as Record<string, unknown>;
  if (!isNumberIn(load, 0, 100_000) || !isNumberIn(cores, 1, 4096) || !isNumberIn(diskFreeGb, 0, 1_000_000)) return undefined;
  return { load: Math.round(load), cores: Math.round(cores), diskFreeGb: Math.round(diskFreeGb) };
};

export type MachineLoadLevel = "light" | "busy" | "overloaded";

/** busy from one runnable task per core, overloaded from 1.5 (a 10-core Mac at load 15). */
export const machineLoadLevel = (machine: Pick<MachineLoad, "load" | "cores">): MachineLoadLevel => {
  const perCore = machine.load / Math.max(1, machine.cores);
  return perCore >= 1.5 ? "overloaded" : perCore >= 1 ? "busy" : "light";
};

export const LOW_DISK_GB = 25;

/** Free disk rounded the way a computer reports it: to 1 GB under 10, 5 GB under 100, 25 GB above. */
export const diskFreeBand = (gb: number): number =>
  gb < 10 ? Math.max(0, Math.floor(gb)) : gb < 100 ? Math.floor(gb / 5) * 5 : Math.floor(gb / 25) * 25;

const loadBand = (machine: Pick<MachineLoad, "load" | "cores">): number =>
  Math.min(6, Math.floor((machine.load / Math.max(1, machine.cores)) * 2));

/** Whether a new reading differs enough from the last one sent to send it. */
export const machineLoadChanged = (last: MachineLoad | undefined, next: MachineLoad): boolean =>
  !last ||
  last.cores !== next.cores ||
  loadBand(last) !== loadBand(next) ||
  diskFreeBand(last.diskFreeGb) !== diskFreeBand(next.diskFreeGb);

/** "load 14 on 10 cores (overloaded), 9 GB disk free (low)" */
export const machineLoadText = (machine: MachineLoad): string => {
  const level = machineLoadLevel(machine);
  const disk = diskFreeBand(machine.diskFreeGb);
  return `load ${machine.load} on ${machine.cores} cores${level === "light" ? "" : ` (${level})`}, ${disk} GB disk free${disk < LOW_DISK_GB ? " (low)" : ""}`;
};