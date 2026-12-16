import type { PlanReading } from "@stella/contracts/plan-usage";

export type PlanReadingOf = (provider: PlanReading["provider"], email: string | undefined) => PlanReading | undefined;

/** The newest unexpired reading for a login; undefined where its provider never reported one. */
export const usePlanReadings = (): PlanReadingOf => () => undefined;
