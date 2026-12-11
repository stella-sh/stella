/** The most of a command's output a tool result shows the model; longer output keeps its start and end and spills to a file. */
export const COMMAND_OUTPUT_MAX_BYTES = 30_000;
export const COMMAND_OUTPUT_BYTES_PER_TOKEN = 4;
export const DEFAULT_COMMAND_OUTPUT_TOKENS = COMMAND_OUTPUT_MAX_BYTES / COMMAND_OUTPUT_BYTES_PER_TOKEN;

const SHOWN = `about ${DEFAULT_COMMAND_OUTPUT_TOKENS.toLocaleString("en-US")} tokens (${COMMAND_OUTPUT_MAX_BYTES / 1000} KB)`;

/**
 * On a computer: a shell keeps the start and end of the first 1 MiB a command prints, and a result too long to show
 * spills what was kept to a file it names.
 */
export const COMMAND_OUTPUT_BUDGET_DESCRIPTION = `Output token budget. Defaults to ${SHOWN}, which is also the most one result shows; longer output keeps its start and end, and what was captured (the start and end of up to 1 MiB) is saved to a file the result names. To keep a whole long log, redirect it to a file.`;

/** In Stella's cloud: a result keeps the start and end of what it shows, with no file and no other budget. */
export const CLOUD_COMMAND_OUTPUT_BUDGET_DESCRIPTION = `Not used here: a result shows at most ${SHOWN}, its start and end, and the middle of longer output is lost. To keep a whole long log, redirect it to a file.`;
