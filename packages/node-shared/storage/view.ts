import { compareIds } from "@stella/contracts/compare-ids";
import {
  type LocalChatEventRecord,
} from "./shared.js";

export const EAGER_TOOL_EVENT_LIMIT = 32;
export const EAGER_TOOL_EVENT_PAYLOAD_BYTES = 4096;
export const EAGER_TOOL_EVENT_SIDE_LIMIT = EAGER_TOOL_EVENT_LIMIT / 2;

export const eventRoleForType = (type: string): string => {
  switch (type) {
    case "user_message":
      return "user";
    case "assistant_message":
      return "assistant";
    case "tool_request":
    case "tool_result":
      return "tool";
    default:
      return "system";
  }
};

export type Cursor = {
  timestamp: number;
  id: string;
  sequence?: number;
};

export const compareTimelineCursor = (a: Cursor, b: Cursor): number => {
  if (
    typeof a.sequence === "number" &&
    Number.isFinite(a.sequence) &&
    typeof b.sequence === "number" &&
    Number.isFinite(b.sequence)
  ) {
    if (a.sequence !== b.sequence) return a.sequence - b.sequence;
    return compareIds(a.id, b.id);
  }
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  return compareIds(a.id, b.id);
};

type ProjectionLimits = {
  stringChars: number;
  arrayItems: number;
  objectKeys: number;
};

const projectBoundedJsonValue = (
  value: any,
  depth: number,
  limits: ProjectionLimits,
): any => {
  if (value == null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value.length <= limits.stringChars
      ? value
      : `${value.slice(0, limits.stringChars)}…`;
  }
  if (depth <= 0) return "[detail omitted]";
  if (Array.isArray(value)) {
    const count = Math.min(value.length, limits.arrayItems);
    const out = new Array(count);
    for (let i = 0; i < count; i += 1) {
      out[i] = projectBoundedJsonValue(value[i], depth - 1, limits);
    }
    return out;
  }
  if (typeof value === "object") {
    const projected: Record<string, unknown> = {};
    const keys = Object.keys(value);
    const take = Math.min(keys.length, limits.objectKeys);
    for (let i = 0; i < take; i += 1) {
      const key = keys[i]!;
      projected[key] = projectBoundedJsonValue(value[key], depth - 1, limits);
    }
    if (keys.length > take) {
      projected.__truncatedKeys = keys.length - take;
    }
    return projected;
  }
  return String(value);
};

const fitsJsonByteLimit = (json: string): boolean => {
  if (json.length > EAGER_TOOL_EVENT_PAYLOAD_BYTES) return false;
  if (json.length * 3 <= EAGER_TOOL_EVENT_PAYLOAD_BYTES) return true;
  return Buffer.byteLength(json, "utf8") <= EAGER_TOOL_EVENT_PAYLOAD_BYTES;
};

const fitsEagerEnvelope = (value: unknown): boolean => {
  const json = JSON.stringify(value);
  if (json === undefined) return true;
  return fitsJsonByteLimit(json);
};

const projectEagerEventPayload = (
  payload: any,
  rawPayloadJson?: string | null,
): { payload: any; projected: boolean } => {
  if (!payload) return { payload, projected: false };
  const markProjected = (value: any) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? {
          ...value,
          __stellaEagerProjection: {
            truncated: true,
            fullDetailAvailable: true,
          },
        }
      : value;
  if (typeof rawPayloadJson === "string") {
    if (fitsJsonByteLimit(rawPayloadJson)) {
      return { payload, projected: false };
    }
  } else {
    try {
      if (fitsEagerEnvelope(payload)) {
        return { payload, projected: false };
      }
    } catch {}
  }
  const projected = markProjected(
    projectBoundedJsonValue(payload, 5, {
      stringChars: 768,
      arrayItems: 10,
      objectKeys: 32,
    }),
  );
  try {
    if (fitsEagerEnvelope(projected)) {
      return { payload: projected, projected: true };
    }
  } catch {}
  const minimal = markProjected(
    projectBoundedJsonValue(payload, 3, {
      stringChars: 192,
      arrayItems: 4,
      objectKeys: 16,
    }),
  );
  try {
    if (fitsEagerEnvelope(minimal)) {
      return { payload: minimal, projected: true };
    }
  } catch {}
  return {
    payload: {
      detailOmitted: true,
      __stellaEagerProjection: {
        truncated: true,
        fullDetailAvailable: true,
      },
    },
    projected: true,
  };
};

export const projectLocalChatUpdateEventWithMetadata = (
  event: LocalChatEventRecord,
  rawPayloadJson?: string | null,
): { event: LocalChatEventRecord; payloadProjected: boolean } => {
  if (
    !event?.payload ||
    event.type === "user_message" ||
    event.type === "assistant_message"
  ) {
    return { event, payloadProjected: false };
  }
  const projected = projectEagerEventPayload(event.payload, rawPayloadJson);
  return {
    event: { ...event, payload: projected.payload },
    payloadProjected: projected.projected,
  };
};

export const projectLocalChatUpdateEvent = (
  event: LocalChatEventRecord,
): LocalChatEventRecord =>
  projectLocalChatUpdateEventWithMetadata(event).event;

