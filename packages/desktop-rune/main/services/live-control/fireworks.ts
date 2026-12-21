import { randomUUID } from 'node:crypto';
import { getLocalLlmCredential } from '@stella/node-shared/storage/llm-credentials';
import type { PlanInput } from './planner.js';

const FIREWORKS_URL = 'https://api.fireworks.ai/inference/v1/chat/completions';
const FIREWORKS_MODEL = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_TOKENS = 256;

export class FireworksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FireworksError';
  }
}

function statusError(status: number): FireworksError {
  if (status === 401 || status === 403) return new FireworksError('Fireworks API key was rejected.');
  if (status === 429) return new FireworksError('Fireworks rate limit exceeded. Try again shortly.');
  if (status >= 500) return new FireworksError('Fireworks service is temporarily unavailable.');
  return new FireworksError('Fireworks request failed.');
}

function extractContent(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== 'object' || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' && content.trim().length > 0 ? content : null;
}

export function createFireworksCompletion(dataDir: string): PlanInput['complete'] {
  let activeDirectionKey: string | null = null;
  let sessionAffinity = '';

  return async (systemPrompt: string, userText: string, signal: AbortSignal): Promise<string> => {
    signal.throwIfAborted();

    const apiKey = dataDir ? getLocalLlmCredential(dataDir, 'fireworks')?.trim() : '';
    if (!apiKey) {
      throw new FireworksError('Fireworks API key is not configured.');
    }

    const directionKey = userText.split('\n', 1)[0] ?? '';
    if (directionKey !== activeDirectionKey || !sessionAffinity) {
      activeDirectionKey = directionKey;
      sessionAffinity = randomUUID();
    }

    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = AbortSignal.any([signal, timeoutSignal]);

    let response: Response;
    try {
      response = await fetch(FIREWORKS_URL, {
        method: 'POST',
        redirect: 'error',
        signal: requestSignal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          'x-session-affinity': sessionAffinity,
        },
        body: JSON.stringify({
          model: FIREWORKS_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userText },
          ],
          reasoning_effort: 'low',
          max_tokens: MAX_TOKENS,
          temperature: 0,
          response_format: { type: 'json_object' },
        }),
      });
    } catch {
      signal.throwIfAborted();
      if (timeoutSignal.aborted) {
        throw new FireworksError('Fireworks request timed out.');
      }
      throw new FireworksError('Could not reach Fireworks.');
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw statusError(response.status);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      signal.throwIfAborted();
      if (timeoutSignal.aborted) {
        throw new FireworksError('Fireworks request timed out.');
      }
      throw new FireworksError('Fireworks returned an invalid response.');
    }

    signal.throwIfAborted();
    const content = extractContent(payload);
    if (!content) {
      throw new FireworksError('Fireworks returned an empty response.');
    }
    return content;
  };
}