export const SCHEDULE_MODEL_MAX_CHARS = 200;

const SCHEDULE_MODEL =
  /^(?:stella|claude|claude-code|codex|codex-cli|chatgpt|[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s]+?)(?::(?:low|medium|high|xhigh|max))?(?::fast)?$/u;

/** The model a schedule is given: undefined when none was passed, "" for the configured one. */
export const scheduleModelArg = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const model = typeof value === "string" ? value.trim() : undefined;
  if (model === "" || model === "default") return "";
  if (model === undefined || model.length > SCHEDULE_MODEL_MAX_CHARS || !SCHEDULE_MODEL.test(model)) {
    throw new Error(
      'model is "<provider>/<model>", "claude-code" or "claude-code/<model>", "antigravity/<model>" or "stella/<model>", then optionally :low to :max and :fast last, or "default" for the configured model.',
    );
  }
  return model;
};
