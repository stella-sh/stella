import {
  ANON_TRIAL_SEARCH_OWNER,
  ANON_TRIAL_SEARCH_PATH,
  type AnonTrialSearchRequest,
} from "@stella/contracts/anon-trial";
import type { WebSearchResult } from "@stella/contracts/backend/search";
import { normalizeStellaSiteUrl } from "@stella/contracts/stella-api";
import type { DeviceSigner } from "@stella/node-shared/home/device.js";
import {
  deviceKeyProofForSigner,
  hybridDeviceProofsFor,
  noteClassicalProofRefused,
  noteHybridProofRefused,
} from "./gateway-session.js";
import { trialMachineId } from "./trial-machine.js";

const SEARCH_TIMEOUT_MS = 100_000;

const errorOf = async (response: Response): Promise<{ code: string; message: string }> => {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    return {
      code: typeof body.error?.code === "string" ? body.error.code : "",
      message: typeof body.error?.message === "string" ? body.error.message : "",
    };
  } catch {
    return { code: "", message: "" };
  }
};

const isSearchResult = (value: unknown): value is WebSearchResult =>
  Boolean(value) &&
  typeof (value as WebSearchResult).text === "string" &&
  Array.isArray((value as WebSearchResult).results);

export const trialWebSearch = async (args: {
  backendUrl: string;
  signer: DeviceSigner;
  query: string;
  category?: string;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchResult> => {
  const fetchImpl = args.fetchImpl ?? fetch;
  const url = `${normalizeStellaSiteUrl(args.backendUrl)}${ANON_TRIAL_SEARCH_PATH}`;
  const machine = await trialMachineId();
  const send = async (now: number, hybrid: boolean) => {
    const body: AnonTrialSearchRequest = {
      deviceKey: await deviceKeyProofForSigner({
        signer: args.signer,
        ownerId: ANON_TRIAL_SEARCH_OWNER,
        gatewayOrigin: new URL(url).origin,
        now,
        hybrid,
      }),
      ...(machine ? { machine } : {}),
      query: args.query,
      ...(args.category ? { category: args.category } : {}),
    };
    return await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
  };
  let hybrid = hybridDeviceProofsFor(args.signer, url);
  let response = await send(Date.now(), hybrid);
  if (response.status === 400) {
    const serverNow = Date.parse(response.headers.get("date") ?? "");
    const { code } = await errorOf(response);
    if (code !== "dpop_invalid" || !Number.isFinite(serverNow)) {
      return { text: "WebSearch failed: the request was refused.", results: [] };
    }
    if (hybrid && noteHybridProofRefused(url, response)) hybrid = false;
    else if (!hybrid && noteClassicalProofRefused(args.signer, url, response)) hybrid = true;
    response = await send(serverNow, hybrid);
  }
  if (response.ok) {
    const payload = (await response.json()) as unknown;
    if (isSearchResult(payload)) return payload;
    return { text: "WebSearch failed: malformed response.", results: [] };
  }
  const { code, message } = await errorOf(response);
  if (code === "sign_in_required") {
    return {
      text: "WebSearch is unavailable: this computer's free signed-out allowance is used up. The user can sign in to Stella (free) to keep searching.",
      results: [],
    };
  }
  return { text: `WebSearch failed: ${message || `HTTP ${response.status}`}`, results: [] };
};
