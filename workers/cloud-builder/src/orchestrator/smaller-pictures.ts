import { Effect } from "effect";
import { isImageRef } from "@stella/contracts/conversation-image-ref";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import { utf8Length } from "../conversation-types.js";
import type { FitPictureArgs, FitPictureResult } from "../picture-fitter.js";

type Part = { type?: string; data?: unknown; mimeType?: unknown; stella?: Record<string, unknown> };
type Picture = Part & { data: string; mimeType: string };

const AT_ONCE = 3;
/** The computer that sent the message waits for its row, and gives up after 20 s. */
const TIME_MS = 9_000;
/** The most paid transformations for one message, shared evenly by its large pictures. */
const MOST_TRANSFORMATIONS = 60;
/** The reference, marks and JSON around each picture. */
const AROUND_BYTES = 512;
/** Below this a picture shows too little to be worth it. */
const SMALLEST = 8 * 1024;
/** Computers keep no record over 512 KiB for the next start; this leaves room for the record around the message. */
const KEPT_ON_COMPUTERS = 496 * 1024;

const isPicture = (part: Part): part is Picture =>
  part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string" && !isImageRef(part.data);

export const hasPictures = (message: AgentMessage): boolean => {
  const { content } = message as { content?: unknown };
  return Array.isArray(content) && (content as Part[]).some(isPicture);
};

/** The longest each picture may be so that all fit in `room`: small ones stay as they are and leave theirs to the rest. */
const shareOf = (lengths: readonly number[], room: number): number => {
  let left = room;
  const ascending = [...lengths].sort((a, b) => a - b);
  for (let index = 0; index < ascending.length; index += 1) {
    const share = Math.floor(left / (ascending.length - index));
    if (ascending[index]! > share) return share;
    left -= ascending[index]!;
  }
  return Number.MAX_SAFE_INTEGER;
};

/**
 * The message with its large pictures made small enough for one row, each naming its stored original. Null when that
 * can't be done in time, for any of them.
 */
export const withSmallerPictures = async (
  message: AgentMessage,
  payloadBytes: number,
  rowLimit: number,
  fit: (picture: Omit<FitPictureArgs, "scope">) => Promise<FitPictureResult>,
): Promise<{ message: AgentMessage; payloadJson: string } | null> => {
  if (!hasPictures(message)) return null;
  const content = [...(message as unknown as { content: Part[] }).content];
  const pictures = content.flatMap((part, index) => (isPicture(part) ? [{ part, index }] : []));
  const lengths = pictures.map(({ part }) => part.data.length + AROUND_BYTES);
  const rest = payloadBytes - pictures.reduce((sum, { part }) => sum + part.data.length, 0);
  const limit = rest <= KEPT_ON_COMPUTERS / 2 ? Math.min(rowLimit, KEPT_ON_COMPUTERS) : rowLimit;
  const room = limit - rest;
  const share = shareOf(lengths, room);
  if (share < SMALLEST) return null;
  const pending = pictures.filter((_, index) => lengths[index]! > share);
  const most = Math.floor(MOST_TRANSFORMATIONS / Math.max(1, pending.length));
  if (most === 0) return null;
  let failed = false;
  const work = async () => {
    for (let next = pending.shift(); next && !failed; next = pending.shift()) {
      const { part, index } = next;
      const { picture } = await fit({ data: part.data, mimeType: part.mimeType, longest: share - AROUND_BYTES, most });
      if (!picture) {
        failed = true;
        return;
      }
      const { original, ...smaller } = picture;
      content[index] = { ...part, ...smaller, stella: { ...part.stella, original } };
    }
  };
  const inTime = await Effect.runPromise(
    Effect.tryPromise({
      try: () => Promise.all(Array.from({ length: Math.min(AT_ONCE, pending.length) }, work)),
      catch: (error) => error,
    }).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({ duration: TIME_MS, orElse: () => Effect.succeed(false) }),
    ),
  ).finally(() => {
    // Nothing more is started for a message that no longer waits.
    failed ||= pending.length > 0;
  });
  if (!inTime || failed) return null;
  const shown = { ...message, content } as unknown as AgentMessage;
  const payloadJson = JSON.stringify(shown);
  return utf8Length(payloadJson) <= limit ? { message: shown, payloadJson } : null;
};