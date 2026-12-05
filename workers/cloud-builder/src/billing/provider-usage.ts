const OPENROUTER_TIMEOUT_MS = 15_000;

type OpenRouterKey = { data?: { usage?: unknown } };
type OpenRouterCredits = { data?: { total_usage?: unknown } };

const readUsd = async <T>(url: string, key: string, pick: (body: T) => unknown): Promise<number | null> => {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const value = Number(pick((await response.json()) as T));
  return Number.isFinite(value) && value >= 0 ? value : null;
};

export const recordProviderUsage = async (env: Cloudflare.Env, now = Date.now()): Promise<void> => {
  const key = (env as unknown as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY?.trim();
  const db = env.DB;
  if (!db || !key) return;
  const [keyUsage, accountUsage] = await Promise.all([
    readUsd<OpenRouterKey>("https://openrouter.ai/api/v1/key", key, (body) => body.data?.usage),
    readUsd<OpenRouterCredits>("https://openrouter.ai/api/v1/credits", key, (body) => body.data?.total_usage),
  ]);
  const rows: Array<[string, number]> = [];
  if (keyUsage !== null) rows.push(["openrouter", keyUsage]);
  if (accountUsage !== null) rows.push(["openrouter-account", accountUsage]);
  if (rows.length === 0) throw new Error("OpenRouter answered neither its key nor its credits usage");
  await db.batch(
    rows.map(([provider, usd]) =>
      db.prepare("INSERT OR IGNORE INTO provider_usage (provider, at, usage_usd) VALUES (?, ?, ?)").bind(provider, now, usd),
    ),
  );
};
