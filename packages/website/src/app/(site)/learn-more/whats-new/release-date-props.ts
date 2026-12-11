import { releaseDateLabel, type StellaRelease } from "@stella/contracts/stella-releases";

export const releaseDateProps = (entry: StellaRelease, month: "long" | "short" = "long") => ({
  label: releaseDateLabel(entry, "en-US", month, { time: false }),
  month,
  date: entry.date,
  ...(entry.from ? {} : { at: entry.at, release: entry.release }),
});
