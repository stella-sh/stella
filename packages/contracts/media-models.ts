import type { Capability } from "./capabilities.js";

export type MediaModelKind = "image" | "video" | "music" | "speech" | "transcription" | "3d";

export type MediaModel = {
  id: string;
  name: string;
  kind: MediaModelKind;
  does: string;
  docsUrl: string;
  plan: Capability | null;
  /** `inputVideoSeconds`: the length of the clips passed in, for models that bill them. */
  price: (input: Record<string, unknown>, output?: unknown, inputVideoSeconds?: number) => number | null;
};

const falDocs = (id: string) => `https://fal.ai/models/${id}/api`;

const num = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const maxNumber = (value: unknown, field: string, depth = 0): number | null => {
  if (depth > 8 || value === null || typeof value !== "object") return null;
  let max = Array.isArray(value) ? null : num((value as Record<string, unknown>)[field]);
  for (const entry of Object.values(value as Record<string, unknown>)) {
    const found = maxNumber(entry, field, depth + 1);
    if (found !== null) max = max === null ? found : Math.max(max, found);
  }
  return max;
};

const GPT_IMAGE_PER_IMAGE: Record<string, [number, number]> = {
  low: [0.00588, 0.01113],
  medium: [0.01317, 0.02595],
  high: [0.05268, 0.10008],
  xhigh: [0.09366, 0.1779],
  max: [0.21072, 0.40026],
};
const GPT_IMAGE_SIZES: Record<string, number> = {
  square_hd: 1024 * 1024,
  square: 512 * 512,
  portrait_4_3: 768 * 1024,
  portrait_16_9: 576 * 1024,
  landscape_4_3: 1024 * 768,
  landscape_16_9: 1024 * 576,
};

const gptImagePrice = (input: Record<string, unknown>): number => {
  const quality = String(input.quality ?? "high").toLowerCase();
  const row = GPT_IMAGE_PER_IMAGE[quality] ?? GPT_IMAGE_PER_IMAGE.high!;
  const size = input.image_size;
  const pixels = isRecord(size)
    ? (num(size.width) ?? 0) * (num(size.height) ?? 0)
    : typeof size === "string" && GPT_IMAGE_SIZES[size] !== undefined
      ? GPT_IMAGE_SIZES[size]!
      :
        Number.POSITIVE_INFINITY;
  const perImage = pixels <= 2_100_000 ? row[0] : row[1];
  const images = Math.max(1, Math.round(num(input.num_images) ?? 1));
  const prompt = typeof input.prompt === "string" ? (input.prompt.length / 4) * 5e-6 : 0;
  const references = list(input.image_urls).length * 1_500 * 8e-6;
  return images * perImage + prompt + references;
};

export const MUSE_VIDEO_MODEL = "meta/muse-video-2";
export const isMuseVideoModel = (id: string): boolean => id === MUSE_VIDEO_MODEL;
// Meta's price for Muse Video 2, per second of the video made and of every clip passed in.
export const MUSE_VIDEO_USD_PER_SECOND = 0.08;

const museVideoPrice = (input: Record<string, unknown>, output?: unknown, inputVideoSeconds = 0): number => {
  const billed = isRecord(output) ? num(output.cost_usd) : null;
  return billed ?? ((num(input.duration) ?? 5) + inputVideoSeconds) * MUSE_VIDEO_USD_PER_SECOND;
};

// Retired Dec 2026: only videos already being made when Muse Video 2 took over still settle with this.
const h3MaxPrice = (input: Record<string, unknown>): number => {
  const rates: Record<string, number> = { "480p": 0.05, "768p": 0.08, "2k": 0.32 };
  return (rates[String(input.resolution ?? "768p").toLowerCase()] ?? 0.16) * Math.min(15, Math.max(0, num(input.duration) ?? 5));
};

const tripoPrice = (input: Record<string, unknown>): number => {
  if (input.texture === false) return 1.0;
  const quality = String(input.texture_quality ?? "standard").toLowerCase();
  return quality === "extreme" ? 1.3 : quality === "detailed" ? 1.2 : 1.1;
};

const ttsText = (input: Record<string, unknown>): string =>
  typeof input.prompt === "string"
    ? input.prompt
    : list(input.turns)
        .map((turn) => (isRecord(turn) && typeof turn.text === "string" ? turn.text : ""))
        .join("");

export const MEDIA_MODELS: readonly MediaModel[] = [
  {
    id: "openai/gpt-image-2.5/flare/text-to-image",
    name: "GPT Image 2.5 Flare",
    kind: "image",
    does: "Generate images from a text prompt.",
    docsUrl: falDocs("openai/gpt-image-2.5/flare/text-to-image"),
    plan: "image_generation",
    price: gptImagePrice,
  },
  {
    id: "openai/gpt-image-2.5/flare/edit",
    name: "GPT Image 2.5 Flare Edit",
    kind: "image",
    does: "Edit or combine images (image_urls) following a text prompt; optional mask.",
    docsUrl: falDocs("openai/gpt-image-2.5/flare/edit"),
    plan: "image_generation",
    price: gptImagePrice,
  },
  {
    id: MUSE_VIDEO_MODEL,
    name: "Muse Video 2",
    kind: "video",
    does: "Make, edit or extend a video with sound: 720p, 4 to 30 seconds. input: { prompt, duration (whole seconds, default 5), ratio (16:9, 9:16, 1:1, 4:3, 3:4 or 21:9), image_url (exact first frame), end_image_url (exact last frame), reference_images: [{ image_url }], reference_videos: [{ video_url }], reference_audios: [{ audio_url }], previous_video: { video_url } }, all but prompt optional; up to 20 pictures with the frames counted, 5 clips, 5 sounds. To animate a photo, give it as image_url. To edit a clip, put it in reference_videos and say what changes. To extend a clip, give it as previous_video: only the new footage comes back, so join it to the clip yourself. Say in the prompt what each reference is for, as @Image1, @Video1, @Audio1. Clips passed in must be MP4 or MOV at exactly 24 fps, sized 1280x720, 720x1280, 960x720, 720x960, 720x720 or 1680x720, at least 4 seconds each, up to 50 MB, and 30 seconds together: convert them with ffmpeg first. Clips passed in cost as much per second as the video made. The docs page is Meta's prompting guide.",
    docsUrl: "https://dev.meta.ai/docs/skills/muse-video-2-guide.md",
    plan: "video_generation",
    price: museVideoPrice,
  },
  {
    id: "bluemetal/yue2",
    name: "BlueMetal",
    kind: "music",
    does: "Generate a full song (about 3 minutes, with vocals and lyrics written for it) or an instrumental from a text prompt: genre, mood, tempo, instruments, any exact lyrics; say \"instrumental\" for no vocals.",
    docsUrl: "https://bluemetal.ai/docs",
    plan: "audio_generation",
    price: () => 0.0095,
  },
  {
    id: "google/gemini-3.8-flash-tts",
    name: "Gemini 3.8 Flash TTS",
    kind: "speech",
    does: "Turn text into speech, one voice or a two-speaker dialogue.",
    docsUrl: falDocs("google/gemini-3.8-flash-tts"),
    plan: "audio_generation",
    price: (input) => (ttsText(input).length / 1_000) * 0.045,
  },
  {
    id: "fal-ai/elevenlabs/speech-to-text/scribe-v2",
    name: "ElevenLabs Scribe v2",
    kind: "transcription",
    does: "Transcribe speech in audio (audio_url) to text, with word timings and speakers.",
    docsUrl: falDocs("fal-ai/elevenlabs/speech-to-text/scribe-v2"),
    plan: null,
    price: (input, output) => {
      if (output === undefined) return null;
      const seconds = maxNumber(output, "end");
      if (seconds === null) return null;
      return (seconds / 60) * 0.008 * (list(input.keyterms).length > 0 ? 1.3 : 1);
    },
  },
  {
    id: "tripo3d/p2/text-to-3d",
    name: "Tripo P2",
    kind: "3d",
    does: "Generate a textured 3D model from a text prompt.",
    docsUrl: falDocs("tripo3d/p2/text-to-3d"),
    plan: "three_d_generation",
    price: tripoPrice,
  },
  {
    id: "tripo3d/p2/image-to-3d",
    name: "Tripo P2 Image to 3D",
    kind: "3d",
    does: "Generate a textured 3D model from an image (image_url).",
    docsUrl: falDocs("tripo3d/p2/image-to-3d"),
    plan: "three_d_generation",
    price: tripoPrice,
  },
];

export const mediaModel = (id: string): MediaModel | null =>
  MEDIA_MODELS.find((model) => model.id === id) ?? null;

const RETIRED_VIDEO_MODELS: Record<string, string> = {
  "minimax/h3-max/text-to-video": "MiniMax H3 Max",
  "minimax/h3-max/image-to-video": "MiniMax H3 Max Image to Video",
  "minimax/h3-max/reference-to-video": "MiniMax H3 Max Reference to Video",
  "minimax/h3-max/extend-video": "MiniMax H3 Max Extend Video",
};

/** The video models of apps released before Muse Video 2: the server makes what they ask for with Muse. */
export const isRetiredVideoModel = (id: string): boolean => Object.hasOwn(RETIRED_VIDEO_MODELS, id);

const RETIRED_MEDIA_MODELS: readonly MediaModel[] = [
  ...Object.entries(RETIRED_VIDEO_MODELS).map(
    ([id, name]): MediaModel => ({
      id,
      name,
      kind: "video",
      does: "Retired: Muse Video 2 makes Stella's videos.",
      docsUrl: falDocs(id),
      plan: "video_generation",
      price: h3MaxPrice,
    }),
  ),
  {
    id: "google/lyria-3.5",
    name: "Lyria 3.5",
    kind: "music",
    does: "Generate a song or instrumental from a text prompt.",
    docsUrl: falDocs("google/lyria-3.5"),
    plan: "audio_generation",
    price: () => 0.1,
  },
];

export const storedMediaModelIds = (kind: MediaModelKind): string[] =>
  [...MEDIA_MODELS, ...RETIRED_MEDIA_MODELS].filter((model) => model.kind === kind).map((model) => model.id);

export const storedMediaModel = (id: string): MediaModel | null =>
  mediaModel(id) ?? RETIRED_MEDIA_MODELS.find((model) => model.id === id) ?? null;

export type MediaOutputFile = Record<string, unknown> & { url: string };

const outputFile = (value: unknown): MediaOutputFile | null =>
  isRecord(value) && typeof value.url === "string" && value.url.trim() ? (value as MediaOutputFile) : null;

export const primaryOutputFiles = (kind: MediaModelKind, output: unknown): MediaOutputFile[] => {
  if (!isRecord(output)) return [];
  const files = (values: unknown[]) => values.map(outputFile).filter((file): file is MediaOutputFile => file !== null);
  switch (kind) {
    case "image":
      return files(list(output.images));
    case "video":
      return files([output.video]);
    case "music":
    case "speech":
      return files([output.audio, output.audio_file]);
    case "3d":
      return files([output.model_mesh, ...(isRecord(output.model_urls) ? Object.values(output.model_urls) : [])]);
    case "transcription":
      return [];
  }
};

export const STELLA_MEDIA_MODELS = {
  image: "openai/gpt-image-2.5/flare/text-to-image",
  imageEdit: "openai/gpt-image-2.5/flare/edit",
  video: MUSE_VIDEO_MODEL,
  music: "bluemetal/yue2",
  speech: "speechify/simba-3.5",
  dictation: "elevenlabs/scribe-v2",
} as const;

export const BYOK_IMAGE_MODELS = {
  openai: "gpt-image-2.5-flare",
  openrouter: "openai/gpt-image-2.5-flare",
  fal: { image: STELLA_MEDIA_MODELS.image, edit: STELLA_MEDIA_MODELS.imageEdit },
} as const;

const IMAGE_ASPECT_SIZES: Record<string, { width: number; height: number }> = {
  "1:1": { width: 1024, height: 1024 },
  "4:3": { width: 1024, height: 768 },
  "3:4": { width: 768, height: 1024 },
  "3:2": { width: 1152, height: 768 },
  "2:3": { width: 768, height: 1152 },
  "16:9": { width: 1280, height: 720 },
  "9:16": { width: 720, height: 1280 },
  "21:9": { width: 1344, height: 576 },
};

export const stellaImageRequest = (args: {
  prompt: string;
  aspectRatio?: string | null;
  size?: { width: number; height: number } | null;
  quality?: string | null;
  numImages?: number | null;
  outputFormat?: string | null;
  imageUrls?: string[];
}): { model: string; input: Record<string, unknown> } => {
  const imageUrls = args.imageUrls ?? [];
  const size = args.size ?? (args.aspectRatio ? IMAGE_ASPECT_SIZES[args.aspectRatio.trim()] : undefined);
  return {
    model: imageUrls.length > 0 ? STELLA_MEDIA_MODELS.imageEdit : STELLA_MEDIA_MODELS.image,
    input: {
      prompt: args.prompt,
      quality: args.quality || "low",
      image_size: size ?? "auto",
      ...(args.numImages ? { num_images: args.numImages } : {}),
      ...(args.outputFormat ? { output_format: args.outputFormat } : {}),
      ...(imageUrls.length > 0 ? { image_urls: imageUrls } : {}),
    },
  };
};
