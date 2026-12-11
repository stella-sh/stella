/**
 * How the app's own instructions reach Antigravity. Antigravity's agent and system prompt stay as Google ships them
 * (the way T3 Code runs it), so the app's prompt goes in the conversation: a block at the start of a user message.
 * Its wording names no product; `APP_WORD` is the one word to change if it should.
 */
export const APP_WORD = "this app";
export const INSTRUCTIONS_TAG = "app_instructions";

const APP_ON_ANTIGRAVITY = `Antigravity's own tools are yours to use alongside the ones ${APP_WORD} adds. Work that goes on after your turn ends through Antigravity's own tools (a command left running in the background, subagents, schedules, messages) isn't seen by ${APP_WORD} and stops when the CLI closes: for anything that should be tracked or reported on, and for shell commands that may take more than a few seconds, use the tools ${APP_WORD} adds.`;

export const appInstructionsBlock = (systemPrompt: string): string =>
  `<${INSTRUCTIONS_TAG}>\nThis conversation runs inside ${APP_WORD}, which works with Antigravity. Its instructions follow; they hold until new ones arrive.\n\n${systemPrompt.trim()}\n\n${APP_ON_ANTIGRAVITY}\n</${INSTRUCTIONS_TAG}>`;

/** Finds the block in a received message (for the draft copy's stand-in CLI). */
export const APP_INSTRUCTIONS_PATTERN = new RegExp(`<${INSTRUCTIONS_TAG}>\\n([\\s\\S]*?)\\n</${INSTRUCTIONS_TAG}>(?:\\n\\n)?`, "u");

/**
 * Notes the app adds to a message in Antigravity's conversation. A new CLI process that resumes a conversation adds
 * its own notice after the prompt ("All your subagents and background tasks have been stopped due to server
 * restart…"); read alone, it tells the model the app's agents and commands died.
 */
export const CLI_RESTARTED_NOTE = `[Note from ${APP_WORD}] The Antigravity CLI process behind this conversation restarted, so a notice after this message may say your subagents and background tasks were stopped due to a server restart. That notice is about work started with Antigravity's own tools. Agents, shells and schedules started with the tools ${APP_WORD} adds are not affected.`;
export const RETRY_NOTE = `[Note from ${APP_WORD}: your last response attempt was dropped on Google's side before it finished. Carry on from where you were with the last message, without redoing finished steps.]`;
