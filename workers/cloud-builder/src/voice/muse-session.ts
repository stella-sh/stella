import {
  estimateVoiceTokens,
  MUSE_REALTIME_SAMPLE_RATE,
  type VoiceHistoryMessage,
} from "@stella/contracts/backend/voice";

/**
 * How long Muse waits after the user goes quiet before it answers (200, 400,
 * 600, 800 or 1000). 400 keeps replies near a second without cutting into a
 * pause for thought.
 */
const ENDPOINTING_DELAY_MS = 400;
/** Muse refuses a call whose earlier turns run over 8,192 tokens. */
const HISTORY_MAX_TOKENS = 7_500;

/** Muse hands nothing over without these, so they say what Stella can do. */
const DELEGATION_INSTRUCTIONS = `## Delegated Backend Capabilities

The backend is Stella itself. It can:
- Read, find, create and edit the user's files, and open and control their apps.
- Drive the browser and search the live web.
- Use the user's connected accounts, calendar, email, memory and past chats.
- Start longer work, schedule it, and change Stella's own settings.

## When to delegate

- Delegate anything the user wants done, anything that depends on their computer, files, apps, accounts or history, and anything current or that you are not sure of.
- Don't delegate greetings, small talk, opinions, thanks, or general knowledge you already know well.
- If the user changes a request that is still running, delegate the new one.

## Notes from Stella

Developer notes that start with "Background:" are for you to know. Use them if the user asks how it is going, and never read them out on their own. Notes that start with "Tell the user:" are to say now, in your own words.`;

/** The `session` half of Muse's handshake. Nothing in it can change once the call starts. */
export const museSessionConfig = (input: {
  instructions: string;
  history: readonly VoiceHistoryMessage[];
  voice: string;
}) => {
  const format = { type: "audio/pcm", rate: MUSE_REALTIME_SAMPLE_RATE };
  return {
    instructions: input.instructions,
    audio: {
      input: {
        format,
        turn_detection: {
          create_response: true,
          vad_settings: { type: "native_vad", endpointing_delay_ms: ENDPOINTING_DELAY_MS },
        },
      },
      output: { format, voice: input.voice },
    },
    delegation: { type: "CLIENT" },
    delegation_instructions: DELEGATION_INSTRUCTIONS,
    ...(input.history.length > 0 ? { preseeded_history: recentHistory(input.history) } : {}),
  };
};

const recentHistory = (history: readonly VoiceHistoryMessage[]): VoiceHistoryMessage[] => {
  const kept: VoiceHistoryMessage[] = [];
  let tokens = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]!;
    tokens += estimateVoiceTokens(entry.text) + 8;
    if (tokens > HISTORY_MAX_TOKENS) break;
    kept.push(entry);
  }
  return kept.reverse();
};