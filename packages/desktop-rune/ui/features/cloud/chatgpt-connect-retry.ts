import type { EngineSettings } from "@stella/contracts/backend/engines";
import { backendClient } from "@/platform/backend/backend-client";

/**
 * `engines.finishConnect`'s error reason when ChatGPT refused the pasted sign-in's code (contracts
 * engines.ts `CHATGPT_CODE_REFUSED_REASON`, servers from e7bfc1001e on). Older servers say "sign-in
 * has ended" instead, with no reason.
 */
const CODE_REFUSED_REASON = "chatgpt_code_refused";

/**
 * Whether ChatGPT refused a sign-in's code. During a connect it doesn't mean a sign-in ended:
 * ChatGPT registered Stella and then refused the code, which is what it does for an account whose
 * plan can't be shared.
 */
export const chatGptCodeRefused = (message: string | null | undefined, error?: unknown): boolean =>
  (error as { reason?: unknown } | null | undefined)?.reason === CODE_REFUSED_REASON ||
  Boolean(message && /sign-in has ended/iu.test(message));

/** What starting again signs in to: the account a registration was saved as, or the registration itself. */
export type ChatGptRetry = { accountId: string } | { clientId: string };

/**
 * Where to start again after a pasted sign-in failed: the registration ChatGPT issued (the
 * address's `client_id`), where ChatGPT says plainly whether the plan can be used, instead of a new
 * registration that fails the same way. Servers before e7bfc1001e saved it as a "Sign in again"
 * account (signed in to by `accountId`); later ones keep only the registration (`clientId`).
 */
export const chatGptRetryForCallback = async (pasted: string, error?: unknown): Promise<ChatGptRetry | null> => {
  const clientId = /[?&]client_id=([A-Za-z0-9_-]+)/u.exec(pasted)?.[1];
  if (!clientId) return null;
  // A server that names the refusal saves no account for it.
  if ((error as { reason?: unknown } | null | undefined)?.reason === CODE_REFUSED_REASON) return { clientId };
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
  const accountId = settings?.connections.find((row) => row.provider === "chatgpt" && row.clientId === clientId)?.accountId;
  return accountId ? { accountId } : { clientId };
};

/** Whether pasted text is the address ChatGPT's sign-in ends on (so a Paste can connect at once). */
export const isChatGptCallback = (text: string): boolean => /\/auth\/callback\?[^#]*\bcode=/u.test(text) && /\bstate=/u.test(text);