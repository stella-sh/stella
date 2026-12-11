import {
  GATEWAY_BYOK_RELAY_PREFIX,
  GATEWAY_DECISIONS_PATH,
  GATEWAY_PREPARE_PATH,
  GATEWAY_RELAY_PREFIX,
  GATEWAY_RESOLVE_PATH,
  GATEWAY_SESSION_CAPABILITY_PATH,
  GATEWAY_VALIDATED_RELAY_PREFIX,
} from "@stella/contracts/gateway/api";
import { isStandInActive, STAND_IN_LOG_PREFIX } from "@stella/contracts/stand-in";

const GATEWAY_PATHS = [
  GATEWAY_RELAY_PREFIX,
  GATEWAY_VALIDATED_RELAY_PREFIX,
  GATEWAY_BYOK_RELAY_PREFIX,
  GATEWAY_PREPARE_PATH,
  GATEWAY_RESOLVE_PATH,
  GATEWAY_SESSION_CAPABILITY_PATH,
  GATEWAY_DECISIONS_PATH,
];
const PROVIDER_HOSTS = [
  "anthropic.com",
  "openai.com",
  "chatgpt.com",
  "generativelanguage.googleapis.com",
  "aiplatform.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "openrouter.ai",
  "x.ai",
  "mistral.ai",
  "groq.com",
  "deepseek.com",
  "together.xyz",
  "fireworks.ai",
  "cerebras.ai",
  "moonshot.ai",
  "z.ai",
  "ai-gateway.vercel.sh",
  "fal.run",
  "fal.ai",
  "replicate.com",
  "elevenlabs.io",
  "stability.ai",
  "runwayml.com",
  "lumalabs.ai",
  "deepgram.com",
  "assemblyai.com",
  "cartesia.ai",
];
const MODEL_PATHS =
  /(?:\/chat\/completions|\/v1\/messages|\/v1\/completions|\/v1\/responses|:(?:stream)?generateContent|\/v1\/realtime(?:\/.*)?|\/v1\/images\/(?:generations|edits)|\/v1\/audio\/(?:speech|transcriptions|translations)|\/v1\/embeddings|\/api\/media\/v1\/generate)$/i;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export const standInRefusal = (address: string): string | null => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (LOOPBACK.has(url.hostname)) return null;
  const host = url.hostname.toLowerCase();
  if (PROVIDER_HOSTS.some((known) => host === known || host.endsWith(`.${known}`))) return "a model provider";
  if (GATEWAY_PATHS.some((prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return "Stella's gateway";
  if (MODEL_PATHS.test(url.pathname)) return "a model API";
  return null;
};

const refused = (address: string, what: string): Error => {
  console.error(`${STAND_IN_LOG_PREFIX} REFUSED a network AI call (${what}) in a stand-in copy: ${address}`);
  return new Error(`This copy's AI is the stand-in: no AI call reaches the network (${what}: ${address}).`);
};

const INSTALLED = Symbol.for("stella.stand-in-guard");
export const installStandInGuard = (): void => {
  const scope = globalThis as { [INSTALLED]?: true };
  if (!isStandInActive(process.env) || scope[INSTALLED]) return;
  scope[INSTALLED] = true;
  console.info(`${STAND_IN_LOG_PREFIX} this copy's AI is the stand-in; AI calls to the network are refused.`);
  const original = globalThis.fetch;
  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const address = input instanceof Request ? input.url : String(input);
    const what = standInRefusal(address);
    if (what) throw refused(`${(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()} ${address}`, what);
    return await original(input, init);
  };
  globalThis.fetch = Object.assign(guarded, original) as typeof fetch;
  const OriginalSocket = globalThis.WebSocket;
  if (typeof OriginalSocket !== "function") return;
  class GuardedWebSocket extends OriginalSocket {
    constructor(url: string | URL, options?: ConstructorParameters<typeof WebSocket>[1]) {
      const address = String(url).replace(/^ws(s?):/, "http$1:");
      const what = standInRefusal(address);
      if (what) throw refused(`socket ${String(url)}`, what);
      super(url, options);
    }
  }
  globalThis.WebSocket = GuardedWebSocket as typeof WebSocket;
};