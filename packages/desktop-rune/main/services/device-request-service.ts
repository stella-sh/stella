import type {
  DeviceRequestErrorCode,
  DeviceRequestMethod,
  HelperFetchResult,
} from "@stella/contracts/turn-plane/device-requests";
import {
  deviceFileMissingMessage,
  type DeviceFileMissingReason,
} from "@stella/contracts/device-files";
import { REMOTE_VIEW_DENIAL_PREFIX } from "../api/display.js";
import { EVIDENCE_THUMBNAIL_VARIANT } from "@stella/contracts/chat-evidence-thumbnails";

export type DeviceRequestHandlers = {
  readFile: (payload: {
    filePath?: unknown;
    conversationId?: unknown;
    offset?: unknown;
    length?: unknown;
  }) => Promise<
    | {
        missing: true;
        mimeType: string;
        path: string;
        reason?: DeviceFileMissingReason;
      }
    | { missing: false; bytes: Uint8Array; mimeType: string }
  >;
  readThumbnail?: DeviceRequestHandlers["readFile"];
  statPath?: (payload: { filePath?: unknown; conversationId?: unknown }) => Promise<unknown>;
  listFolder?: (payload: { filePath?: unknown; conversationId?: unknown }) => Promise<unknown>;
  renderOfficePreview: (payload: {
    filePath?: unknown;
    sessionId?: unknown;
    conversationId?: unknown;
  }) => Promise<string>;
  voiceConfig: (payload: Record<string, unknown>) => Promise<unknown>;
  voiceExecuteTool: (payload: Record<string, unknown>) => Promise<unknown>;
  releaseSavedValue?: (payload: Record<string, unknown>) => Promise<unknown>;
  /** A desktop App's call to its helper from another device (views-host `helperFetch`). */
  helperFetch?: (payload: Record<string, unknown>) => Promise<HelperFetchResult>;
  claudeLogin?: {
    start: (payload: Record<string, unknown>) => Promise<unknown>;
    finish: (payload: Record<string, unknown>) => Promise<unknown>;
    cancel: (payload: Record<string, unknown>) => Promise<unknown>;
  };
};

export type DeviceRequestAnswer =
  | { ok: true; contentType: string; bodyBase64: string }
  | { ok: false; code: DeviceRequestErrorCode; message: string };

const json = (value: unknown): DeviceRequestAnswer => ({
  ok: true,
  contentType: "application/json",
  bodyBase64: Buffer.from(JSON.stringify(value ?? null), "utf8").toString(
    "base64",
  ),
});

const failure = (error: unknown): DeviceRequestAnswer => {
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : "Your computer could not answer that request.";
  const forbidden =
    message.startsWith(REMOTE_VIEW_DENIAL_PREFIX) ||
    message.includes("from mobile is limited") ||
    message.includes("cloud workspace") ||
    message.includes("only supports:");
  return {
    ok: false,
    code: forbidden ? "forbidden" : "failed",
    message: message.slice(0, 500),
  };
};

export const serveDeviceRequest = async (
  handlers: DeviceRequestHandlers | null,
  request: {
    method: DeviceRequestMethod;
    params: Record<string, unknown>;
  },
): Promise<DeviceRequestAnswer> => {
  if (!handlers) {
    return {
      ok: false,
      code: "failed",
      message: "Stella on your computer is still starting. Try again in a moment.",
    };
  }
  try {
    switch (request.method) {
      case "file.read": {
        const read =
          request.params.variant === EVIDENCE_THUMBNAIL_VARIANT && handlers.readThumbnail
            ? handlers.readThumbnail
            : handlers.readFile;
        const result = await read({
          filePath: request.params.filePath,
          conversationId: request.params.conversationId,
          ...(request.params.offset !== undefined || request.params.length !== undefined
            ? { offset: request.params.offset, length: request.params.length }
            : {}),
        });
        if (result.missing) {
          return {
            ok: false,
            code: "not_found",
            message: deviceFileMissingMessage(result.reason, result.path),
          };
        }
        return {
          ok: true,
          contentType: result.mimeType,
          bodyBase64: Buffer.from(
            result.bytes.buffer,
            result.bytes.byteOffset,
            result.bytes.byteLength,
          ).toString("base64"),
        };
      }
      case "file.stat":
      case "file.list": {
        const handler =
          request.method === "file.stat" ? handlers.statPath : handlers.listFolder;
        if (!handler) {
          return { ok: false, code: "failed", message: "This version of Stella can't do that." };
        }
        return json(
          await handler({
            filePath: request.params.filePath,
            conversationId: request.params.conversationId,
          }),
        );
      }
      case "officePreview.render": {
        const html = await handlers.renderOfficePreview({
          filePath: request.params.filePath,
          sessionId: request.params.sessionId,
          conversationId: request.params.conversationId,
        });
        return {
          ok: true,
          contentType: "text/html; charset=utf-8",
          bodyBase64: Buffer.from(html, "utf8").toString("base64"),
        };
      }
      case "voice.config":
        return json(await handlers.voiceConfig(request.params));
      case "voice.executeTool":
        return json(await handlers.voiceExecuteTool(request.params));
      case "claude.login.start":
      case "claude.login.finish":
      case "claude.login.cancel": {
        const login = handlers.claudeLogin;
        if (!login) {
          return { ok: false, code: "failed", message: "Claude Code sign-in isn't available on this computer." };
        }
        const run =
          request.method === "claude.login.start"
            ? login.start
            : request.method === "claude.login.finish"
              ? login.finish
              : login.cancel;
        return json(await run(request.params));
      }
      case "helper.fetch": {
        if (!handlers.helperFetch) {
          return { ok: false, code: "failed", message: "This version of Stella can't run Apps for other devices. Update Stella on this computer." };
        }
        try {
          return json(await handlers.helperFetch(request.params));
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          const message = error instanceof Error && error.message ? error.message.slice(0, 2_000) : "The App's helper didn't answer.";
          return { ok: false, code: code === "not_found" || code === "forbidden" || code === "too_large" || code === "timeout" ? code : "failed", message };
        }
      }
      case "savedValues.release": {
        if (!handlers.releaseSavedValue) {
          return { ok: false, code: "failed", message: "Saved values aren't available on this computer." };
        }
        return json(await handlers.releaseSavedValue(request.params));
      }
      default:
        return { ok: false, code: "bad_request", message: "Unknown request." };
    }
  } catch (error) {
    return failure(error);
  }
};
