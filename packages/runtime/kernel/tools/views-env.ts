export const hostRendersViews = (): boolean =>
  process.env.STELLA_VIEWS === "1" || (process.env.STELLA_VIEWS !== "0" && process.env.STELLA_LAUNCHER_ENGINE === "rune");
