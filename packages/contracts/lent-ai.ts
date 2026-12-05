export const LENT_AI_FILE_ENV = "STELLA_LENT_AI_FILE";
export const LENT_AI_FILE_PARTS = ["state", "lent-ai.json"] as const;
export const LENT_AI_CAPABILITY = "stella-lent-ai";
export const LENT_AI_TOKEN_HEADER = "x-stella-lent-ai";
export const LENT_AI_TARGET_HEADER = "x-stella-lent-target";
export const LENT_AI_GATEWAY_PATH = "/gateway";
export const LENT_AI_CREDENTIALS_PATH = "/credentials";
export const LENT_AI_PROVIDER_PATH = "/provider";
export const LENT_AI_PROVIDER_SOCKET_PATH = "/provider-socket";

/** What a copy is given in place of a model key or login token. A JWT keeps its claims, which some clients read. */
export const LENT_AI_STAND_IN_PREFIX = "stella-lent-ai-key-";
const STAND_IN = /(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)?stella-lent-ai-key-[A-Za-z0-9_-]{20,}/g;
export const lentAiStandIns = (text: string): string[] => text.match(STAND_IN) ?? [];
export const lentAiStandInMark = (standIn: string): string => standIn.slice(standIn.indexOf(LENT_AI_STAND_IN_PREFIX));
export const replaceLentAiStandIns = (text: string, real: (standIn: string) => string): string => text.replace(STAND_IN, real);

export type LentAiEndpoint = { url: string; token: string; pid: number };

export const parseLentAiEndpoint = (text: string): LentAiEndpoint | null => {
  try {
    const value = JSON.parse(text) as Partial<LentAiEndpoint> | null;
    if (!value || typeof value.url !== "string" || typeof value.token !== "string") return null;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(value.url) || value.token.length < 32) return null;
    return { url: value.url, token: value.token, pid: typeof value.pid === "number" ? value.pid : 0 };
  } catch {
    return null;
  }
};