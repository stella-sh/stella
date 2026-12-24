import { isMuseVideoModel } from "@stella/contracts/media-models";
import { imageShape, videoShape, type SourceShape } from "./source-shape.js";

type Input = Record<string, unknown>;
type Kind = "image" | "video" | "audio";
type Frame = { url: string; line: (tag: string) => string };

const KINDS = ["image", "video", "audio"] as const;
const DEFAULT_SECONDS = 5;
const MIN_SECONDS = 4;
const MAX_SECONDS = 30;
const RATIOS: ReadonlyArray<readonly [string, number]> = [
  ["16:9", 16 / 9],
  ["9:16", 9 / 16],
  ["1:1", 1],
  ["4:3", 4 / 3],
  ["3:4", 3 / 4],
  ["21:9", 21 / 9],
];
const FIELDS = [
  "prompt",
  "duration",
  "ratio",
  "aspect_ratio",
  "resolution",
  "image_url",
  "end_image_url",
  "reference_images",
  "reference_videos",
  "reference_audios",
  "previous_video",
];

const isRecord = (value: unknown): value is Input => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export class MuseInputError extends Error {}

/** Meta's file_id and video_id reach anything Stella's account holds, whoever made it, so only links are taken. */
const sourceUrl = (entry: unknown, kind: Kind, field: string): string => {
  const url = isRecord(entry) ? text(entry[`${kind}_url`]) : text(entry);
  if (!url) throw new MuseInputError(`${field}: give each one as { ${kind}_url: "https://…" } (or a data: URL). Ids like file_id and video_id aren't available here.`);
  return url;
};

type References = Record<Kind, string[]>;

/** The references of the retired H3 Max endpoints, which released apps still send. */
const addEarlierReferences = (input: Input, references: References): void => {
  for (const kind of KINDS) {
    for (const entry of list(input[`reference_${kind}_urls`])) if (text(entry)) references[kind].push(text(entry)!);
  }
  for (const entry of list(input.reference_conditions)) {
    const kind = isRecord(entry) ? KINDS.find((name) => entry.type === name) : undefined;
    const url = kind ? text((entry as Input).url) : null;
    if (kind && url) references[kind].push(url);
  }
};

const framesOf = (input: Input): Frame[] => {
  const frames: Frame[] = [];
  const start = text(input.image_url);
  const middle = text(input.middle_image_url);
  const end = text(input.end_image_url);
  if (start) {
    frames.push({ url: start, line: (tag) => `The clip opens directly on ${tag}, unchanged and with the same framing, as its first frame.` });
  }
  if (middle) {
    const at = Number(input.middle_frame_time);
    frames.push({
      url: middle,
      line: (tag) => `${Number.isFinite(at) && at > 0 ? `Around ${at} seconds in` : "Halfway through"}, the clip passes through ${tag}.`,
    });
  }
  if (end) {
    frames.push({ url: end, line: (tag) => `The clip ends exactly on ${tag} as its last frame, reached in one continuous shot without a cut.` });
  }
  return frames;
};

const nearestRatio = ({ width, height }: SourceShape): string | null => {
  if (!width || !height) return null;
  const distance = (ratio: number) => Math.abs(Math.log(width / height / ratio));
  return RATIOS.reduce((best, next) => (distance(next[1]) < distance(best[1]) ? next : best))[0];
};

const secondsOf = (value: unknown): number | null => {
  const seconds = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds : null;
};

const clampSeconds = (seconds: number): number => Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(seconds)));

/**
 * A video request as Meta's API takes it. Muse has no field for a first or last frame, but it opens and ends on a
 * reference picture the prompt names for that, so each frame becomes a reference with a line of its own.
 */
export const museVideoRequest = async (modelId: string, input: Input): Promise<{ input: Input; inputVideoSeconds: number }> => {
  const earlier = !isMuseVideoModel(modelId);
  if (!earlier) {
    const unknown = Object.keys(input).filter((field) => !FIELDS.includes(field));
    if (unknown.length > 0) throw new MuseInputError(`Muse Video 2 has no ${unknown.join(", ")}. Its fields are ${FIELDS.join(", ")}.`);
  }
  let prompt = text(input.prompt);
  if (!prompt) throw new MuseInputError("prompt: describe the video.");
  const references: References = {
    image: list(input.reference_images).map((entry) => sourceUrl(entry, "image", "reference_images")),
    video: list(input.reference_videos).map((entry) => sourceUrl(entry, "video", "reference_videos")),
    audio: list(input.reference_audios).map((entry) => sourceUrl(entry, "audio", "reference_audios")),
  };
  if (earlier) addEarlierReferences(input, references);
  const previous = earlier
    ? text(input.video_url)
    : input.previous_video === undefined || input.previous_video === null
      ? null
      : sourceUrl(input.previous_video, "video", "previous_video");
  const lines: string[] = [];
  const soundtrack = earlier ? text(input.target_audio_url) : null;
  if (soundtrack) {
    references.audio.push(soundtrack);
    lines.push(`Use @Audio${references.audio.length} as the unchanged soundtrack.`);
  }
  if (earlier) {
    // H3 Max prompts say "Image 1"; Muse only links the tag "@Image1".
    prompt = prompt.replace(/(?<!@)\b(Image|Video|Audio) (\d{1,2})\b/g, (whole, name: string, index: string) =>
      Number(index) >= 1 && Number(index) <= references[name.toLowerCase() as Kind].length ? `@${name}${Number(index)}` : whole,
    );
  }
  const frames = framesOf(input);
  for (const frame of frames) {
    references.image.push(frame.url);
    lines.push(frame.line(`@Image${references.image.length}`));
  }

  const shapes = await Promise.all([...(previous ? [previous] : []), ...references.video].map(videoShape));
  // An unreadable clip counts at the most Muse takes in one request, so its cost is always covered.
  const inputVideoSeconds = shapes.some((shape) => !shape.seconds)
    ? MAX_SECONDS
    : Math.min(MAX_SECONDS, shapes.reduce((total, shape) => total + shape.seconds!, 0));
  // One clip and nothing to continue is an edit: it keeps the clip's own length unless told otherwise.
  const edited = !previous && references.video.length === 1 ? shapes[0] : undefined;
  const asked = secondsOf(input.duration);
  const duration = asked === null ? clampSeconds(edited?.seconds ?? DEFAULT_SECONDS) : earlier ? clampSeconds(asked) : asked;
  const askedRatio = text(input.ratio) ?? text(input.aspect_ratio);
  const clip = previous ? shapes[0] : edited;
  const ratio =
    askedRatio && askedRatio !== "auto" && askedRatio !== "adaptive"
      ? askedRatio
      : ((clip ? nearestRatio(clip) : null) ?? (frames[0] ? nearestRatio(await imageShape(frames[0].url)) : null) ?? "16:9");
  return {
    inputVideoSeconds,
    input: {
      prompt: [prompt, ...lines].join("\n\n"),
      duration,
      resolution: "720p",
      ratio,
      ...(previous ? { previous_video: { video_url: previous } } : {}),
      ...(references.image.length > 0 ? { reference_images: references.image.map((url) => ({ image_url: url })) } : {}),
      ...(references.video.length > 0 ? { reference_videos: references.video.map((url) => ({ video_url: url })) } : {}),
      ...(references.audio.length > 0 ? { reference_audios: references.audio.map((url) => ({ audio_url: url })) } : {}),
    },
  };
};