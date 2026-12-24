import { MUSE_VIDEO_USD_PER_SECOND } from "@stella/contracts/media-models";
import { MediaProviderError, type ProviderOutcome } from "./provider.js";

/**
 * Muse Video 2 on Meta's own API, under a key that only makes videos, so trouble with it never reaches chat.
 * Meta takes no idempotency key: a submit whose answer is lost is reported and never sent again. Over the
 * account's requests per minute it says 429 before any work starts, so that job waits its turn (`busy`).
 */
const VIDEOS = "https://api.meta.ai/v1/videos";
const META_MODEL = "muse-video-2.0";
const TIMEOUT_MS = 60_000;

const NOT_CHARGED = "Nothing was charged.";
const UNAVAILABLE = `Muse Video 2 can't make videos for Stella right now. ${NOT_CHARGED} Try again later.`;
const BLOCKED = `Meta, whose model makes Stella's videos, doesn't accept video requests from this account, so Stella can't make this video. ${NOT_CHARGED}`;
const CLIP_HELP =
  "Muse only takes MP4 or MOV clips at exactly 24 fps with no rotation flag, sized 1280x720, 720x1280, 960x720, 720x960, 720x720 or 1680x720, up to 50 MB each, each at least 4 seconds and 30 seconds together. Convert the clip and send it again, for example: ffmpeg -i in.mov -vf \"scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,fps=24\" -c:v libx264 -pix_fmt yuv420p -c:a aac out.mp4";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const headers = (apiKey: string) => ({ authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "application/json" });

const readJson = async (response: Response): Promise<unknown> => {
  const body = await response.text();
  try {
    return body ? JSON.parse(body) : null;
  } catch {
    return null;
  }
};

type MetaError = { code: string; message: string };
const errorIn = (data: unknown): MetaError => {
  const error = isRecord(data) && isRecord(data.error) ? data.error : {};
  return {
    code: typeof error.code === "string" ? error.code : "",
    message: typeof error.message === "string" ? error.message.replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 400) : "",
  };
};

const isBlocked = ({ code, message }: MetaError): boolean => code === "user_blocked" || /^user_blocked\b/i.test(message);
const isRefusal = ({ code }: MetaError): boolean => code === "content_policy_violation";

const refused = ({ message }: MetaError): string =>
  `Muse Video 2 refused this video under Meta's content rules${message ? ` (${message})` : ""}. ${NOT_CHARGED} Famous people, politicians, film studio characters and sexual or deceptive content of real people are never allowed; a different prompt or picture may work.`;

const unusable = ({ message }: MetaError): string =>
  `Muse Video 2 can't use this request${message ? `: ${message}` : ""}. ${NOT_CHARGED}${/reference_videos|previous_video|video_url|input video|fps|frame rate/i.test(message) ? ` ${CLIP_HELP}` : ""}`;

const submitFailure = (status: number, error: MetaError): MediaProviderError => {
  if (isBlocked(error)) return new MediaProviderError(BLOCKED, true, "user_blocked");
  if (isRefusal(error)) return new MediaProviderError(refused(error), true, "content_policy_violation");
  if (status === 429 || status === 503) return new MediaProviderError("Video is busy right now.", true, "busy");
  if (status === 400 || status === 413 || status === 422) return new MediaProviderError(unusable(error), true, "invalid_request");
  return new MediaProviderError(UNAVAILABLE, true, "unavailable");
};

export const submitMetaVideo = async (args: {
  apiKey: string;
  jobId: string;
  input: Record<string, unknown>;
}): Promise<{ requestId: string; status: string }> => {
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(VIDEOS, {
      method: "POST",
      headers: headers(args.apiKey),
      body: JSON.stringify({ ...args.input, model: META_MODEL }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = await readJson(response);
  } catch (error) {
    console.error(JSON.stringify({ event: "video_submit_lost", jobId: args.jobId, message: String(error) }));
    throw new MediaProviderError(UNAVAILABLE, true, "unavailable");
  }
  if (!response.ok) {
    const error = errorIn(data);
    console.error(JSON.stringify({ event: "video_submit_refused", jobId: args.jobId, status: response.status, ...error }));
    throw submitFailure(response.status, error);
  }
  if (!isRecord(data) || typeof data.id !== "string" || !data.id) throw new MediaProviderError(UNAVAILABLE, true, "unavailable");
  return { requestId: data.id, status: data.status === "in_progress" ? "IN_PROGRESS" : "IN_QUEUE" };
};

const billedUsd = (usage: unknown): number | null => {
  if (!isRecord(usage)) return null;
  const made = Number(usage.output_video_seconds);
  const given = Number(usage.input_video_seconds ?? 0);
  return Number.isFinite(made) && Number.isFinite(given) && made > 0 ? (made + given) * MUSE_VIDEO_USD_PER_SECOND : null;
};

export const pollMetaVideo = async (apiKey: string, requestId: string): Promise<ProviderOutcome> => {
  const url = `${VIDEOS}/${encodeURIComponent(requestId)}`;
  const response = await fetch(url, { headers: headers(apiKey), signal: AbortSignal.timeout(TIMEOUT_MS) });
  const data = await readJson(response);
  if (!response.ok || !isRecord(data)) throw new Error(`Meta video status returned ${response.status}.`);
  if (data.status === "completed") {
    const cost = billedUsd(data.usage);
    return {
      state: "succeeded",
      payload: {
        video: { url: `${url}/content`, content_type: "video/mp4", file_name: `${requestId}.mp4` },
        ...(cost === null ? {} : { cost_usd: cost }),
      },
    };
  }
  if (data.status === "failed") {
    const error = errorIn(data);
    console.error(JSON.stringify({ event: "video_failed", requestId, ...error }));
    if (isBlocked(error)) return { state: "failed", message: BLOCKED, code: "user_blocked" };
    if (isRefusal(error)) return { state: "failed", message: refused(error), code: "content_policy_violation" };
    if (error.code === "invalid_request") return { state: "failed", message: unusable(error), code: "invalid_request" };
    return {
      state: "failed",
      message: `Muse Video 2 couldn't make this video${error.message ? `: ${error.message}` : ""}. ${NOT_CHARGED} Try again.`,
      code: error.code || "failed",
    };
  }
  return { state: "pending", running: data.status === "in_progress" };
};

/** Meta's download address needs the key; it goes to that address only. */
export const metaDownloadHeaders = (apiKey: string, url: string): Record<string, string> =>
  url.startsWith(`${VIDEOS}/`) ? { authorization: `Bearer ${apiKey}` } : {};