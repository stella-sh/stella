import { connect, type Socket } from "node:net";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  ATTACHED_TOOL_PROTOCOL_VERSION,
  ATTACHED_TOOL_REQUEST_MAX_BYTES,
  ATTACHED_TOOL_RESPONSE_MAX_BYTES,
  AttachedToolProtocolError,
  type AttachedToolControlResponse,
  type AttachedToolResponse,
  decodeAttachedToolFrame,
  encodeAttachedToolFrame,
  parseAttachedToolControlResponse,
  parseAttachedToolResponse,
} from "./attached-tool-protocol.js";

const FINGERPRINT = /^[0-9a-f]{64}$/u;

const toolCallIdOf = (request: unknown): string => {
  const value = (request as Record<string, unknown> | null)?.toolCallId;
  return typeof value === "string" && value.length > 0 && value.length <= 256
    ? value
    : "unknown";
};

const fingerprintOf = (request: unknown): string => {
  const value = (request as Record<string, unknown> | null)?.fingerprint;
  return typeof value === "string" && FINGERPRINT.test(value)
    ? value
    : "0".repeat(64);
};

export const attachedToolClientFailure = (
  request: unknown,
  message: string,
): AttachedToolControlResponse | AttachedToolResponse => {
  const isControl =
    Boolean(request) &&
    typeof request === "object" &&
    "control" in (request as Record<string, unknown>);
  const error =
    message.slice(0, 8_000) || "The attached tool host is unreachable.";
  return isControl
    ? { version: ATTACHED_TOOL_PROTOCOL_VERSION, status: "failed", error }
    : {
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        status: "failed",
        toolCallId: toolCallIdOf(request),
        fingerprint: fingerprintOf(request),
        error,
      };
};

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export const ATTACHED_TOOL_INLINE_RESULT_PREFIX = "STELLA_INLINE_RESULT:";

export type AttachedToolClientPaths = Readonly<{
  socketPath: string;
  requestPath: string;
  resultPath: string;
  unlinkRequest?: boolean;
  inlineLimit?: number;
}>;

export const attachedToolClientPaths = (
  argv: readonly string[],
): AttachedToolClientPaths => {
  const flag = (name: string): string => {
    const index = argv.indexOf(name);
    const value = index >= 0 ? argv[index + 1] : undefined;
    if (!value || !path.isAbsolute(value) || value.includes("\u0000")) {
      throw new Error(`Attached tool client requires ${name}.`);
    }
    return value;
  };
  const inlineIndex = argv.indexOf("--inline-limit");
  const inlineRaw = inlineIndex >= 0 ? Number(argv[inlineIndex + 1]) : NaN;
  const inlineLimit =
    Number.isSafeInteger(inlineRaw) && inlineRaw > 0
      ? Math.min(inlineRaw, ATTACHED_TOOL_RESPONSE_MAX_BYTES)
      : undefined;
  return {
    socketPath: flag("--socket"),
    requestPath: flag("--request"),
    resultPath: flag("--result"),
    ...(argv.includes("--unlink-request") ? { unlinkRequest: true } : {}),
    ...(inlineLimit !== undefined ? { inlineLimit } : {}),
  };
};

const roundTrip = (socketPath: string, frame: unknown): Promise<unknown> =>
  new Promise((resolve, reject) => {
    let buffered = "";
    // A character can be split between chunks: decode across them, never each on its own.
    const decoder = new StringDecoder("utf8");
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      outcome();
    };
    const socket: Socket = connect(socketPath, () => {
      socket.write(`${encodeAttachedToolFrame(frame)}\n`, (error) => {
        if (error) finish(() => reject(error));
      });
    });
    socket.on("data", (chunk: Buffer) => {
      buffered += decoder.write(chunk);
      if (
        Buffer.byteLength(buffered, "utf8") > ATTACHED_TOOL_RESPONSE_MAX_BYTES
      ) {
        finish(() => reject(new AttachedToolProtocolError("frame")));
        return;
      }
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      const line = buffered.slice(0, newline);
      finish(() => {
        try {
          resolve(
            decodeAttachedToolFrame(line, ATTACHED_TOOL_RESPONSE_MAX_BYTES),
          );
        } catch (error) {
          reject(asError(error));
        }
      });
    });
    socket.on("error", (error) => finish(() => reject(error)));
    socket.on("end", () =>
      finish(() => reject(new AttachedToolProtocolError("frame"))),
    );
  });

export const runAttachedToolClientAsync = async (
  paths: AttachedToolClientPaths,
): Promise<void> => {
  const requestText = await readFile(paths.requestPath, "utf8");
  if (paths.unlinkRequest) {
    await rm(paths.requestPath, { force: true }).catch(() => undefined);
  }
  const request = decodeAttachedToolFrame(
    requestText,
    ATTACHED_TOOL_REQUEST_MAX_BYTES,
  );
  const isControl =
    Boolean(request) &&
    typeof request === "object" &&
    "control" in (request as Record<string, unknown>);
  let answer: AttachedToolControlResponse | AttachedToolResponse;
  try {
    const frame = await roundTrip(paths.socketPath, request);
    answer = isControl
      ? parseAttachedToolControlResponse(frame)
      : parseAttachedToolResponse(frame);
  } catch (error) {
    answer = attachedToolClientFailure(request, asError(error).message);
  }
  const encoded = encodeAttachedToolFrame(answer);
  if (
    paths.inlineLimit !== undefined &&
    Buffer.byteLength(encoded, "utf8") <= paths.inlineLimit
  ) {
    process.stdout.write(`${ATTACHED_TOOL_INLINE_RESULT_PREFIX}${encoded}\n`);
    return;
  }
  await mkdir(path.dirname(paths.resultPath), {
    mode: 0o700,
    recursive: true,
  });
  await writeFile(
    paths.resultPath,
    `${encoded}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
};
