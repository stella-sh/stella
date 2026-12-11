import type { EngineSettings } from "@stella/contracts/backend/engines";
import { backendClient } from "@/platform/backend/backend-client";

/**
 * The server's answer when ChatGPT refuses a sign-in's code (contracts chatgpt-siwc.ts
 * `chatGptErrorFrom`). During a connect it doesn't mean a sign-in ended: ChatGPT registered Stella
 * and then refused the code, which is what it does for an account whose plan can't be shared.
 */
export const chatGptCodeRefused = (message: string | null | undefined): boolean =>
  Boolean(message && /sign-in has ended/iu.test(message));

/**
 * The ChatGPT account a pasted callback's registration (its `client_id`) was saved as. Starting
 * again with it signs in to that registration, where ChatGPT says plainly whether the plan can be
 * used, instead of making another registration that fails the same way.
 */
export const chatGptAccountForCallback = async (pasted: string): Promise<string | null> => {
  const clientId = /[?&]client_id=([A-Za-z0-9_-]+)/u.exec(pasted)?.[1];
  if (!clientId) return null;
  const settings = await new Promise<EngineSettings | null>((resolve) => {
    let done = false;
    let stop: (() => void) | undefined;
    const finish = (value: EngineSettings | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 4000);
    try {
      stop = backendClient.watch("engines.get", {}, (value) => finish(value), () => finish(null));
    } catch {
      finish(null);
    }
    if (done) stop?.();
  });
  return settings?.connections.find((row) => row.provider === "chatgpt" && row.clientId === clientId)?.accountId ?? null;
};

/** Whether pasted text is the address ChatGPT's sign-in ends on (so a Paste can connect at once). */
export const isChatGptCallback = (text: string): boolean => /\/auth\/callback\?[^#]*\bcode=/u.test(text) && /\bstate=/u.test(text);