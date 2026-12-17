import type { GpuRequest } from "./backend/gpu.js";
import { MEDIA_MODELS, type MediaModelKind } from "./media-models";

export type MediaOperation =
  | { op: "models" }
  | { op: "generate"; request: string; idempotencyKey?: string }
  | { op: "job"; jobId: string };

export type XApiOperation =
  | { op: "connectUrl" }
  | { op: "finishConnect"; connectCode: string }
  | { op: "connections" }
  | {
      op: "request";
      path: string;
      method?: string;
      query?: Record<string, unknown>;
      body?: unknown;
    };

export type MessagesApiOperation = { op: "call"; name: string; args: Record<string, unknown> };

export type NativeApiHttpResult = { status: number; body: unknown };

export type NativeApiRequest =
  | { api: "gpu"; operation: GpuRequest }
  | { api: "media"; operation: MediaOperation }
  | { api: "x"; operation: XApiOperation }
  | { api: "messages"; operation: MessagesApiOperation };

export const NATIVE_API_PATH = "/api/cloud/native-api";

export const MEDIA_IMAGE_TOOL = "media_image";
export const MEDIA_GENERATE_TOOL = "media_generate";
export const MEDIA_JOB_TOOL = "media_job";
export const MEDIA_MODELS_TOOL = "media_models";

export const LEGACY_IMAGE_TOOL = "image_gen";
export const LEGACY_VIDEO_TOOL = "video_gen";

export const IMAGE_CARD_TOOLS: ReadonlySet<string> = new Set([MEDIA_IMAGE_TOOL, LEGACY_IMAGE_TOOL]);

export const showsImageCard = (toolName: unknown, details: unknown): boolean => {
  if (typeof toolName !== "string") return false;
  if (IMAGE_CARD_TOOLS.has(toolName)) return true;
  const filePaths = (details as { filePaths?: unknown } | null)?.filePaths;
  return toolName === MEDIA_GENERATE_TOOL && Array.isArray(filePaths) && filePaths.length > 0;
};

export const X_TOOL_NAMES = ["x_search", "x_read", "x_post", "x_request", "x_status", "x_connect"] as const;
export type XToolName = (typeof X_TOOL_NAMES)[number];

export const MEDIA_TOOL_NAMES = [MEDIA_IMAGE_TOOL, MEDIA_GENERATE_TOOL, MEDIA_JOB_TOOL, MEDIA_MODELS_TOOL] as const;

export const NATIVE_API_TOOL_NAMES: readonly string[] = [...MEDIA_TOOL_NAMES, ...X_TOOL_NAMES];

export type BuiltinNamespace = "media" | "x";

export const BUILTIN_NAMESPACE_SUMMARIES: Readonly<Record<BuiltinNamespace, string>> = {
  media: "image, video, music, speech, 3D, transcription",
  x: "X/Twitter search, read, post",
};

export type NativeToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  searchTerms: readonly string[];
  namespace: BuiltinNamespace;
  replay: "safe" | "keyed" | "unsafe";
};

const MEDIA_SEARCH_TERMS = [
  "generate media",
  "video clip",
  "music song",
  "speech voice tts",
  "3d model",
  "transcribe audio",
] as const;

export const MEDIA_IMAGE_SEARCH_TERMS = ["generate image", "draw picture", "edit image", "illustration photo"] as const;

export const MEDIA_IMAGE_DESCRIPTION =
  "Generate or edit a still image with the provider chosen in Models → Image (Stella managed, or the user's OpenAI, OpenRouter or Fal key), billed to the user's plan. Waits for the final outcome and returns the saved file paths; in Stella's own chat the image also shows as a card under the reply, so don't describe or link it there unless asked. Never resubmit, poll or open it: a pending call is reattached after interruptions.";

const fileHint =
  "A local file goes in as a file:// URL and a Drive file as stella://drive/<path>, anywhere the model takes a URL; both are uploaded with the request.";

export const MEDIA_GENERATE: NativeToolSpec = {
  name: MEDIA_GENERATE_TOOL,
  namespace: "media",
  replay: "keyed",
  searchTerms: MEDIA_SEARCH_TERMS,
  description: `Run any of Stella's media models (video, music, speech, 3D, transcription, images) by id from media_models, billed to the user's plan. input is the model's own input from its docs page, passed untouched. ${fileHint} Waits up to waitSeconds and saves every output file (in Stella's own chat they also show as a card); a job still running returns its jobId for media_job, never resubmit it. Set the length and quality asked for (video bills per second).`,
  parameters: {
    type: "object",
    properties: {
      model: { type: "string", description: "Model id from media_models." },
      input: {
        type: "object",
        description: "The model's own input, with the field names and values its docs page gives.",
      },
      waitSeconds: {
        type: "integer",
        minimum: 0,
        maximum: 900,
        description: "How long to wait for the result before returning the jobId. Defaults to 600.",
      },
    },
    required: ["model", "input"],
  },
};

export const MEDIA_JOB: NativeToolSpec = {
  name: MEDIA_JOB_TOOL,
  namespace: "media",
  replay: "safe",
  searchTerms: ["media job status", "check generation"],
  description:
    "Check a media job media_generate returned still running; when it has finished, saves its output files and returns them like media_generate.",
  parameters: {
    type: "object",
    properties: {
      jobId: { type: "string" },
      waitSeconds: {
        type: "integer",
        minimum: 0,
        maximum: 900,
        description: "How long to wait for it to finish. Defaults to 0 (check once).",
      },
    },
    required: ["jobId"],
  },
};

export const MEDIA_MODELS_SPEC: NativeToolSpec = {
  name: MEDIA_MODELS_TOOL,
  namespace: "media",
  replay: "safe",
  searchTerms: ["media models list", "which video music speech models"],
  description:
    "List Stella's media models: id, kind (image, video, music, speech, transcription, 3d), what each does and its docs page. Fetch a model's docs page for its input before its first media_generate call.",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["image", "video", "music", "speech", "transcription", "3d"] },
    },
  },
};

const xSpec = (spec: Omit<NativeToolSpec, "namespace">): NativeToolSpec => ({ ...spec, namespace: "x" });

const X_ACCOUNT_CHANGE =
  "Needs the user's go-ahead; a request for exactly this action is the go-ahead.";

export const X_TOOL_SPECS: readonly NativeToolSpec[] = [
  xSpec({
    name: "x_search",
    replay: "safe",
    searchTerms: ["twitter search", "tweets posts", "x search recent"],
    description:
      "Search recent X (Twitter) posts (last 7 days) through the user's connected X account. query uses X search syntax (from:user, -is:retweet, lang:en, \"exact phrase\"). Returns X API v2 JSON with authors and media expanded.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 10, maximum: 100, description: "Defaults to 10." },
      },
      required: ["query"],
    },
  }),
  xSpec({
    name: "x_read",
    replay: "safe",
    searchTerms: ["read tweet", "x post thread", "twitter url"],
    description: "Read one X (Twitter) post by id or URL, with its author, media, metrics and referenced posts.",
    parameters: {
      type: "object",
      properties: { post: { type: "string", description: "Post id or x.com / twitter.com URL." } },
      required: ["post"],
    },
  }),
  xSpec({
    name: "x_post",
    replay: "unsafe",
    searchTerms: ["tweet", "post to x", "reply twitter"],
    description: `Post to X (Twitter) as the user, optionally as a reply or quote. Text only. ${X_ACCOUNT_CHANGE}`,
    parameters: {
      type: "object",
      properties: {
        text: { type: "string" },
        replyTo: { type: "string", description: "Post id or URL to reply to." },
        quote: { type: "string", description: "Post id or URL to quote." },
      },
      required: ["text"],
    },
  }),
  xSpec({
    name: "x_request",
    replay: "unsafe",
    searchTerms: ["x api v2", "twitter user timeline followers"],
    description: `Call any X API v2 endpoint on api.x.com as the user (e.g. /2/users/me, /2/users/by/username/:name, /2/users/:id/tweets); Stella adds the token. Media upload isn't supported. Changes to the account (likes, follows, DMs, deletes) need the user's go-ahead; a request for exactly that action is the go-ahead.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "X API v2 path starting with /2/." },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        query: { type: "object" },
        body: {},
      },
      required: ["path"],
    },
  }),
  xSpec({
    name: "x_status",
    replay: "safe",
    searchTerms: ["x connected account", "twitter connection"],
    description: "Whether the user's X (Twitter) account is connected to Stella, and as whom.",
    parameters: { type: "object", properties: {} },
  }),
  xSpec({
    name: "x_connect",
    replay: "unsafe",
    searchTerms: ["connect x account", "link twitter"],
    description:
      "Connect the user's X (Twitter) account. Without code it returns a URL for the user to approve; they paste back the one-time code the page shows, which you pass as code (it works once, for 10 minutes).",
    parameters: {
      type: "object",
      properties: { code: { type: "string" } },
    },
  }),
];

export const NATIVE_TOOL_SPECS: readonly NativeToolSpec[] = [MEDIA_GENERATE, MEDIA_JOB, MEDIA_MODELS_SPEC, ...X_TOOL_SPECS];

export const nativeToolSpec = (name: string): NativeToolSpec | undefined =>
  NATIVE_TOOL_SPECS.find((spec) => spec.name === name);

const asText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

export const xPostId = (value: unknown): string | null => {
  const text = asText(value);
  if (!text) return null;
  return (text.match(/(?:status|statuses)\/(\d+)/u) ?? text.match(/^(\d+)$/u))?.[1] ?? null;
};

const X_POST_FIELDS = {
  expansions: "author_id,attachments.media_keys,referenced_tweets.id",
  "tweet.fields": "article,attachments,conversation_id,created_at,entities,public_metrics,referenced_tweets",
  "user.fields": "id,name,username,verified",
  "media.fields": "duration_ms,height,preview_image_url,type,url,width",
} as const;

export const xToolOperation = (
  name: string,
  args: Record<string, unknown>,
): { operation: XApiOperation } | { error: string } => {
  switch (name) {
    case "x_status":
      return { operation: { op: "connections" } };
    case "x_connect": {
      const code = asText(args.code);
      return { operation: code ? { op: "finishConnect", connectCode: code } : { op: "connectUrl" } };
    }
    case "x_search": {
      const query = asText(args.query);
      if (!query) return { error: "x_search needs a query." };
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 10;
      return {
        operation: {
          op: "request",
          path: "/2/tweets/search/recent",
          query: {
            query,
            max_results: Math.max(10, Math.min(limit, 100)),
            expansions: "author_id,attachments.media_keys",
            "tweet.fields": "attachments,conversation_id,created_at,entities,public_metrics",
            "user.fields": X_POST_FIELDS["user.fields"],
            "media.fields": X_POST_FIELDS["media.fields"],
          },
        },
      };
    }
    case "x_read": {
      const id = xPostId(args.post);
      if (!id) return { error: "x_read needs an X post id or URL." };
      return { operation: { op: "request", path: `/2/tweets/${id}`, query: { ...X_POST_FIELDS } } };
    }
    case "x_post": {
      const text = asText(args.text);
      if (!text) return { error: "x_post needs text." };
      const replyTo = args.replyTo === undefined ? null : xPostId(args.replyTo);
      const quote = args.quote === undefined ? null : xPostId(args.quote);
      if (args.replyTo !== undefined && !replyTo) return { error: "replyTo must be an X post id or URL." };
      if (args.quote !== undefined && !quote) return { error: "quote must be an X post id or URL." };
      return {
        operation: {
          op: "request",
          path: "/2/tweets",
          method: "POST",
          body: {
            text,
            ...(replyTo ? { reply: { in_reply_to_tweet_id: replyTo } } : {}),
            ...(quote ? { quote_tweet_id: quote } : {}),
          },
        },
      };
    }
    case "x_request": {
      const path = asText(args.path);
      if (!path) return { error: "x_request needs an X API v2 path such as /2/users/me." };
      const method = asText(args.method)?.toUpperCase() ?? "GET";
      const query =
        args.query && typeof args.query === "object" && !Array.isArray(args.query)
          ? (args.query as Record<string, unknown>)
          : {};
      return {
        operation: {
          op: "request",
          path,
          method,
          query,
          ...(args.body !== undefined ? { body: args.body } : {}),
        },
      };
    }
    default:
      return { error: `${name} is not an X tool.` };
  }
};

const errorOf = (body: unknown, status: number): string => {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const message = asText(record.error) ?? asText(record.message) ?? asText(record.detail) ?? asText(record.title);
    if (message) return message;
  }
  return `Request failed with status ${status}.`;
};

export const X_NOT_CONNECTED_HINT = "Connect it with tools.x_connect() and give the user the URL it returns.";

export const xToolOutcome = (
  name: string,
  result: NativeApiHttpResult,
): { result: unknown } | { error: string } => {
  if (result.status < 200 || result.status >= 300) {
    const message = errorOf(result.body, result.status);
    return { error: /not connected|expired/iu.test(message) ? `${message} ${X_NOT_CONNECTED_HINT}` : message };
  }
  if (name === "x_status") {
    const connections = (result.body as { connections?: unknown } | null)?.connections;
    const list = Array.isArray(connections) ? connections : [];
    return { result: { connected: list.length > 0, connections: list } };
  }
  if (name === "x_connect") {
    const body = (result.body ?? {}) as Record<string, unknown>;
    if (typeof body.url === "string") {
      return {
        result: {
          url: body.url,
          expiresAt: body.expiresAt,
          next: "Give the user this URL to approve; then call x_connect({ code }) with the one-time code they paste back.",
        },
      };
    }
    return { result: body };
  }
  return { result: result.body };
};

export const mediaHttpError = (result: NativeApiHttpResult): string => errorOf(result.body, result.status);

export type MediaModelListing = { id: string; name: string; kind: MediaModelKind; does: string; docsUrl: string };

export const mediaModelListing = (kind?: unknown): MediaModelListing[] =>
  MEDIA_MODELS.filter((model) => typeof kind !== "string" || model.kind === kind).map(
    ({ id, name, kind: modelKind, does, docsUrl }) => ({ id, name, kind: modelKind, does, docsUrl }),
  );

export type MediaOutputKind = "image" | "video" | "audio" | "model3d" | "download";

export type MediaOutputUrl = { kind: MediaOutputKind; url: string; extension: string };

const OUTPUT_KIND_BY_KEY: Record<string, { kind: MediaOutputKind; extension: string }> = {
  images: { kind: "image", extension: "png" },
  image: { kind: "image", extension: "png" },
  video: { kind: "video", extension: "mp4" },
  audio: { kind: "audio", extension: "mp3" },
  audio_file: { kind: "audio", extension: "mp3" },
  model_mesh: { kind: "model3d", extension: "glb" },
  model_urls: { kind: "model3d", extension: "glb" },
};

const urlExtension = (url: string): string | null => {
  try {
    return new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/iu)?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
};

export const mediaOutputUrls = (output: unknown): MediaOutputUrl[] => {
  const found = new Map<string, MediaOutputUrl>();
  const visit = (value: unknown, as: { kind: MediaOutputKind; extension: string }, depth: number) => {
    if (depth > 8 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, as, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.url === "string" && /^https?:/iu.test(record.url) && !found.has(record.url)) {
      const named = typeof record.file_name === "string" ? record.file_name.match(/\.([a-z0-9]{2,5})$/iu)?.[1] : undefined;
      found.set(record.url, {
        kind: as.kind,
        url: record.url,
        extension: named?.toLowerCase() ?? urlExtension(record.url) ?? as.extension,
      });
    }
    for (const [key, entry] of Object.entries(record)) visit(entry, OUTPUT_KIND_BY_KEY[key] ?? as, depth + 1);
  };
  visit(output, { kind: "download", extension: "bin" }, 0);
  return [...found.values()];
};

const MAX_OUTPUT_TEXT_CHARS = 200_000;

export const mediaOutputForModel = (output: unknown): unknown => {
  try {
    const text = JSON.stringify(output);
    if (text === undefined || text.length <= MAX_OUTPUT_TEXT_CHARS) return output;
    const record = output && typeof output === "object" ? (output as Record<string, unknown>) : null;
    const transcript = typeof record?.text === "string" ? record.text : null;
    return transcript
      ? { text: transcript, truncated: "Word timings left out: the full output was too large." }
      : { truncated: `The output was ${text.length} characters; only its files were kept.` };
  } catch {
    return undefined;
  }
};

export const STELLA_DRIVE_URL_PREFIX = "stella://drive/";

export const mediaJobDone = (status: unknown): boolean =>
  status === "succeeded" || status === "failed" || status === "canceled" || status === "unknown";