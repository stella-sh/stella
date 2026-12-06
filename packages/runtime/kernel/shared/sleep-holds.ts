export type SleepHold = {
  key: string;
  blocker: () => string | null;
  carry?: () => Record<string, unknown> | undefined;
};

const holds = new Set<SleepHold>();
let carried: Record<string, unknown> = {};

export const registerSleepHold = (hold: SleepHold): (() => void) => {
  holds.add(hold);
  return () => {
    holds.delete(hold);
  };
};

export const sleepHoldBlockers = (): string[] =>
  [...holds].flatMap((hold) => {
    const blocker = hold.blocker();
    return blocker ? [blocker] : [];
  });

export const collectSleepCarry = (): Record<string, Record<string, unknown>> | undefined => {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(carried)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = { ...(value as Record<string, unknown>) };
    }
  }
  for (const hold of holds) {
    const value = hold.carry?.();
    if (value) out[hold.key] = { ...out[hold.key], ...value };
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export const restoreSleepCarry = (value: unknown): void => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    carried = { ...(value as Record<string, unknown>) };
  }
};

export const takeSleepCarry = (key: string): unknown => {
  const value = carried[key];
  delete carried[key];
  return value;
};
export const CODE_RUNTIME_PROCESS_ARG = "--stella-code-runtime=";

const codeRuntimePids = new Set<number>();

export const noteCodeRuntimeProcess = (pid: number | undefined): (() => void) => {
  if (!pid) return () => undefined;
  codeRuntimePids.add(pid);
  return () => {
    codeRuntimePids.delete(pid);
  };
};

export const isCodeRuntimeProcess = (pid: number): boolean => codeRuntimePids.has(pid);
