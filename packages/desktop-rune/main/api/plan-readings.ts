import path from "node:path";
import { currentPlanReadings, PLAN_READINGS_FILE, type PlanReading } from "@stella/contracts/plan-usage";
import { readPrivateJsonValueSync } from "@stella/node-shared/shared/private-fs";
import { subscribe } from "./define.js";
import { planReadingsChanged } from "./events.js";

export const readPlanReadings = (stellaDataDir: string): PlanReading[] =>
  currentPlanReadings(readPrivateJsonValueSync(path.join(stellaDataDir, "agent", PLAN_READINGS_FILE)), Date.now());

export const createPlanReadingsApi = (options: { getStellaDataDir: () => string | null | undefined }) => ({
  planReadings: {
    list: (): PlanReading[] => {
      const dir = options.getStellaDataDir();
      return dir ? readPlanReadings(dir) : [];
    },
    onChanged: subscribe(planReadingsChanged),
  },
});
