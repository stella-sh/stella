export const COMMAND_OUTPUT_MAX_BYTES = 30_000;
export const COMMAND_OUTPUT_BYTES_PER_TOKEN = 4;
export const DEFAULT_COMMAND_OUTPUT_TOKENS = COMMAND_OUTPUT_MAX_BYTES / COMMAND_OUTPUT_BYTES_PER_TOKEN;

const SHOWN = `about ${DEFAULT_COMMAND_OUTPUT_TOKENS.toLocaleString("en-US")} tokens (${COMMAND_OUTPUT_MAX_BYTES / 1000} KB)`;

export const COMMAND_OUTPUT_BUDGET_DESCRIPTION = `Output token budget. Defaults to ${SHOWN}, which is also the most one result shows; longer output keeps its start and end, and what was captured (the start and end of up to 1 MiB) is saved to a file the result names. To keep a whole long log, redirect it to a file.`;

export const CLOUD_COMMAND_OUTPUT_BUDGET_DESCRIPTION = `Not used here: a result shows at most ${SHOWN}, its start and end, and the middle of longer output is lost. To keep a whole long log, redirect it to a file.`;
