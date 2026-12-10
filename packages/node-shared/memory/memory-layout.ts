export const MEMORIES_DIR = "memories";

export const MAIN_MEMORY_FILE = "main.md";
export const MAIN_MEMORY_RELATIVE_PATH = `${MEMORIES_DIR}/${MAIN_MEMORY_FILE}`;
export const PERSONALITY_FILE = "PERSONALITY.md";

export const MAIN_MEMORY_DISPLAY_PATH = "~/.stella/memories/main.md";

export const MAIN_MEMORY_INJECTED_MAX_CHARS = 23_000;
export const MAIN_MEMORY_NEAR_CAP_RATIO = 0.9;

export const RULES_MEMORY_FILE = "rules.md";
export const RULES_MEMORY_RELATIVE_PATH = `${MEMORIES_DIR}/${RULES_MEMORY_FILE}`;
export const RULES_MEMORY_DISPLAY_PATH = "~/.stella/memories/rules.md";
export const RULES_MEMORY_MAX_CHARS = 6_000;

const formatChars = (chars: number): string => chars.toLocaleString("en-US");

export const mainMemoryCapNote = (chars: number): string | undefined => {
  const size = `main.md is ${formatChars(chars)}/${formatChars(MAIN_MEMORY_INJECTED_MAX_CHARS)} characters`;
  const fix = "Move area detail into its area file, or tighten lines.";
  if (chars > MAIN_MEMORY_INJECTED_MAX_CHARS) {
    return `${size}; anything past the cap is cut from your context. ${fix}`;
  }
  if (chars >= MAIN_MEMORY_INJECTED_MAX_CHARS * MAIN_MEMORY_NEAR_CAP_RATIO) {
    return `${size}; near the cap, past which the rest is cut from your context and writes that grow it are refused. ${fix}`;
  }
  return undefined;
};

export const rulesMemoryCapNote = (chars: number): string | undefined =>
  chars > RULES_MEMORY_MAX_CHARS
    ? `rules.md is ${formatChars(chars)}/${formatChars(RULES_MEMORY_MAX_CHARS)} characters; anything past the cap is cut from your context.`
    : undefined;
