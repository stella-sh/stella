import { TooMuch, type Complete, type Message, type ModelUse } from './brain.js';

const URL = 'https://api.fireworks.ai/inference/v1/chat/completions';
const MODEL = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
const EFFORT = 'low';
const FIRST_BYTE_MS = 9_000;
/** How long the first try gets before it is asked again. */
const AGAIN_MS = 3_000;
/** More for each picture in the conversation: with a hundred, the first word takes four to six seconds. */
const PICTURE_MS = 100;
/** As long as the model itself allows: how much she thinks is up to her, and is never cut short. */
const MAX_TOKENS = 131_072;
/** A connection this long without a single byte is dead. */
const DEAD_MS = 9_000;
/** How long the count of what an answer took is waited for once the answer itself is in use. */
const COUNT_MS = 1_000;

export class FireworksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FireworksError';
  }
}

type Part = {
  choices?: Array<{ delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: Array<{ index?: number; function?: { name?: string | null; arguments?: string | null } }> | null }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } | null; prompt_tokens_details?: { cached_tokens?: number } | null } | null;
};

/** Nothing came back in the time it was given. */
class Hung extends FireworksError {}
const refused = (status: number) =>
  new FireworksError(
    status === 401 || status === 403
      ? 'Fireworks didn’t accept the saved key.'
      : status === 429
        ? 'Fireworks is busy. Try again in a moment.'
        : 'Fireworks isn’t answering. Try again in a moment.',
  );

const wire = ({ role, text, picture, thought }: Message) => ({
  role,
  ...(role === 'assistant' && thought ? { reasoning_content: thought } : {}),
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
  /** A request that hangs is asked again soon: nearly every answer has begun long before that. */
  async function* asked(messages: Message[], signal: AbortSignal, spent?: (use: ModelUse) => void, thinks?: (piece: string | null) => void): AsyncGenerator<string> {
    let begun = false;
    try {
      for await (const piece of ask(messages, signal, AGAIN_MS, spent, thinks)) {
        begun = true;
        yield piece;
      }
    } catch (error) {
      if (!(error instanceof Hung) || begun) throw error;
      thinks?.(null);
      yield* ask(messages, signal, FIRST_BYTE_MS, spent, thinks);
    }
  }
  return asked;

  async function* ask(messages: Message[], signal: AbortSignal, patience: number, spent?: (use: ModelUse) => void, thinks?: (piece: string | null) => void): AsyncGenerator<string> {
    const key = readKey();
    if (!key) throw new FireworksError('Add a Fireworks key to use Live control.');
    const began = performance.now();
    const since = () => Math.round(performance.now() - began);
    const use: ModelUse = { effort: EFFORT, firstTokenMs: null, firstWordMs: null, endMs: 0, thoughtChars: 0, thoughtTokens: null, answerTokens: null, promptTokens: null, pictures: messages.filter((one) => one.picture).length, cachedTokens: null, calls: null, finish: null, cut: null };
    const tell = () => spent?.({ ...use, endMs: use.endMs || since() });
    const slow = new AbortController();
    const timer = setTimeout(() => slow.abort(), patience + use.pictures * PICTURE_MS);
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
          reasoning_effort: EFFORT,
          max_tokens: MAX_TOKENS,
          temperature: 0,
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
    } catch (error) {
      use.cut = signal.aborted ? 'no longer needed' : slow.signal.aborted ? 'no answer in time' : 'failed';
      tell();
      signal.throwIfAborted();
      throw slow.signal.aborted ? new Hung(refused(504).message) : error instanceof Error ? new FireworksError('Couldn’t reach Fireworks.') : error;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok || !response.body) {
      const why = await response.text().catch(() => '');
      use.cut = 'failed';
      tell();
      if (response.status === 413 || (response.status === 400 && /image|token|context|length|large/iu.test(why))) throw new TooMuch(refused(response.status).message);
      throw refused(response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let said = false;
    /** Now and then it writes its commands as calls to tools it was never given, and the provider takes them out of the text. They are its answer all the same. */
    const calls: Array<{ name: string; given: string }> = [];
    const asLines = (): string | null => {
      if (!calls.length) return null;
      use.calls = JSON.stringify(calls).slice(0, 600);
      const lines = calls.splice(0).map(({ name, given }) => {
        let values: unknown = given;
        try {
          values = JSON.parse(given);
        } catch {
          // Not a list of values: taken as it stands.
        }
        const parts = values && typeof values === 'object' ? Object.entries(values).map(([key, value]) => `<parameter name="${key}">${typeof value === 'string' ? value.replace(/\n/gu, '\\n') : JSON.stringify(value)}</parameter>`).join('') : String(values ?? '');
        return `<invoke name="${name}">${parts}</invoke>`;
      });
      use.firstWordMs ??= since();
      use.endMs = since();
      said = true;
      return `\n${lines.join('\n')}\n`;
    };
    /** The next of its answer; null once there is no more. */
    const next = async (): Promise<string | null> => {
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) {
          let dead: ReturnType<typeof setTimeout> | undefined;
          const { done, value } = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              dead = setTimeout(() => reject(new Hung(refused(504).message)), DEAD_MS);
            }),
          ]).finally(() => clearTimeout(dead));
          if (done) return asLines();
          buffer += decoder.decode(value, { stream: true });
          continue;
        }
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return asLines();
        const part = JSON.parse(data) as Part;
        if (part.usage) {
          use.thoughtTokens = part.usage.completion_tokens_details?.reasoning_tokens ?? null;
          use.answerTokens = (part.usage.completion_tokens ?? 0) - (use.thoughtTokens ?? 0);
          use.promptTokens = part.usage.prompt_tokens ?? null;
          use.cachedTokens = part.usage.prompt_tokens_details?.cached_tokens ?? null;
        }
        const choice = part.choices?.[0];
        if (choice?.finish_reason) use.finish = choice.finish_reason;
        for (const { index = 0, function: call } of choice?.delta?.tool_calls ?? []) {
          const one = (calls[index] ??= { name: '', given: '' });
          one.name += call?.name ?? '';
          one.given += call?.arguments ?? '';
        }
        if (choice?.finish_reason === 'length') use.cut = 'too long';
        const thinking = choice?.delta?.reasoning_content ?? '';
        if (thinking) thinks?.(thinking);
        const thought = thinking.length;
        const piece = choice?.delta?.content ?? '';
        if (thought || piece) use.firstTokenMs ??= since();
        use.thoughtChars += thought;
        if (!piece) continue;
        said ||= piece.trim() !== '';
        if (said) use.firstWordMs ??= since();
        use.endMs = since();
        return piece;
      }
    };
    let whole = false;
    let failed = false;
    try {
      for (let piece = await next(); piece !== null; piece = await next()) {
        signal.throwIfAborted();
        yield piece;
      }
      whole = true;
    } catch (error) {
      failed = true;
      if (!signal.aborted) use.cut = error instanceof Hung ? 'no answer in time' : 'failed';
      throw error;
    } finally {
      if (whole || failed || signal.aborted) {
        if (signal.aborted) use.cut ??= 'no longer needed';
        tell();
        await reader.cancel().catch(() => undefined);
      } else {
        // Its last line was all she needed. What it took is only said after that, and nothing waits for it.
        const enough = setTimeout(() => void reader.cancel().catch(() => undefined), COUNT_MS);
        void (async () => {
          while ((await next()) !== null);
        })()
          .catch(() => undefined)
          .finally(() => {
            clearTimeout(enough);
            tell();
            void reader.cancel().catch(() => undefined);
          });
      }
    }
  }
}
