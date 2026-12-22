import type { Complete, Message } from './brain.js';

const URL = 'https://api.fireworks.ai/inference/v1/chat/completions';
const MODEL = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
const FIRST_BYTE_MS = 9_000;
/** Room for the thinking a picture takes as well as the answer: cut short, there is no answer at all. */
const MAX_TOKENS = 2_400;
/** Now and then it thinks in circles and never answers. Past this many characters of thinking it is asked again to just answer. */
const MAX_THOUGHT = 2_200;

export class FireworksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FireworksError';
  }
}

const refused = (status: number) =>
  new FireworksError(
    status === 401 || status === 403
      ? 'Fireworks didn’t accept the saved key.'
      : status === 429
        ? 'Fireworks is busy. Try again in a moment.'
        : 'Fireworks isn’t answering. Try again in a moment.',
  );

const wire = ({ role, text, picture }: Message) => ({
  role,
  content: picture
    ? [
        { type: 'image_url', image_url: { url: picture } },
        { type: 'text', text },
      ]
    : text,
});

/** DeepSeek V4.1 Flash 1214 Ultra-fast at low reasoning, streamed. One session keeps to one replica, so its prompt stays cached. */
export function fireworks(readKey: () => string | undefined): Complete {
  const affinity = crypto.randomUUID();
  return async function* (messages, signal) {
    for (const effort of ['low', 'none'] as const) {
      let said = false;
      for await (const piece of ask(messages, effort, signal)) {
        said ||= piece.trim() !== '';
        yield piece;
      }
      if (said) return;
    }
  };

  async function* ask(messages: Message[], effort: 'low' | 'none', signal: AbortSignal): AsyncGenerator<string> {
    const key = readKey();
    if (!key) throw new FireworksError('Add a Fireworks key to use Live control.');
    const slow = new AbortController();
    const timer = setTimeout(() => slow.abort(), FIRST_BYTE_MS);
    let response: Response;
    try {
      response = await fetch(URL, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, slow.signal]),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-session-affinity': affinity },
        body: JSON.stringify({
          model: MODEL,
          messages: messages.map(wire),
          reasoning_effort: effort,
          max_tokens: MAX_TOKENS,
          temperature: 0,
          stream: true,
        }),
      });
    } catch (error) {
      signal.throwIfAborted();
      throw slow.signal.aborted ? refused(504) : error instanceof Error ? new FireworksError('Couldn’t reach Fireworks.') : error;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw refused(response.status);
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let said = false;
    let thought = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      buffer += decoder.decode(chunk, { stream: true });
      let end = buffer.indexOf('\n');
      while (end >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        const delta = (JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null; reasoning_content?: string | null } }> }).choices?.[0]?.delta;
        thought += delta?.reasoning_content?.length ?? 0;
        // Leaving the loop closes the stream.
        if (!said && thought > MAX_THOUGHT) return;
        const piece = delta?.content;
        if (piece) {
          said ||= piece.trim() !== '';
          yield piece;
        }
      }
    }
  }
}
