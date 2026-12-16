import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Harness } from "@earendil-works/pi-durable";
import { currentPlanReadings, planReadingOf, type PlanReading, type PlanUsage } from "@stella/contracts/plan-usage";
import { readJsonFile, writeJsonFile } from "../storage/json-file.ts";

type PlanReadingsOptions = { file: string; changed(): void; report(error: unknown): void };

/** Keeps each login's newest allowance from the replies any chat or task commits, wherever they ran. */
export const planReadings = ({ file, changed, report }: PlanReadingsOptions) => {
  const noted = new Map<string, number>();
  let saving = Promise.resolve();

  const save = async (reading: PlanReading) => {
    const kept = await readJsonFile(file, (value) => (Array.isArray(value) ? value : undefined), (): unknown[] => [], report);
    const next = currentPlanReadings([...kept, reading], Date.now());
    if (JSON.stringify(next) === JSON.stringify(kept)) return;
    await writeJsonFile(file, next);
    changed();
  };

  const note = (receipt: PlanUsage | undefined) => {
    const reading = planReadingOf(receipt, Date.now());
    if (!reading) return;
    const login = `${reading.provider}:${reading.account}`;
    if (reading.sampledAt <= (noted.get(login) ?? 0)) return;
    noted.set(login, reading.sampledAt);
    saving = saving.then(() => save(reading)).catch(report);
  };

  return {
    observe: (harness: Harness) =>
      harness.observeCommits({
        advance: ({ changes }) => {
          for (const change of changes) {
            if (change.type !== "entry" || change.value.kind !== "pi.assistant") continue;
            note((change.value.model?.[0] as (AssistantMessage & { planUsage?: PlanUsage }) | undefined)?.planUsage);
          }
        },
        end: () => undefined,
      }),
  };
};
