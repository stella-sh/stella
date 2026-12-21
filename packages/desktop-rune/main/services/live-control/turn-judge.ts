import { getLocalLlmCredential } from '@stella/node-shared/storage/llm-credentials';

const DECISIONS_URL = 'https://openrouter.ai/api/v1/decisions';
const TURN_MODEL = 'typesafe/jev-1.16';
const TIMEOUT_MS = 1_500;
const MAX_STATE_CHARS = 4_000;

/** One live question about the words so far. Null when it can't be judged in time; the caller then waits for a pause. */
export async function judgeTurn(dataDir: string, state: unknown, questions: unknown): Promise<unknown> {
  if (typeof state !== 'string' || !state || state.length > MAX_STATE_CHARS || typeof questions !== 'object' || !questions) return null;
  const apiKey = getLocalLlmCredential(dataDir, 'openrouter')?.trim();
  if (!apiKey) return null;
  try {
    const response = await fetch(DECISIONS_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: TURN_MODEL, provider: { data_collection: 'deny' }, state, questions }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}