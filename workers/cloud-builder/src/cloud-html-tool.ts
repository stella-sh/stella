import type { TSchema } from "@sinclair/typebox";
import { shareDocumentId, type SavedCanvasShare } from "@stella/contracts/backend/shares";
import {
  HTML_TOOL_DESCRIPTION,
  HTML_TOOL_NAME,
  HTML_TOOL_PARAMETERS,
  htmlCanvasSlug,
} from "@stella/runtime/kernel/tools/defs/html-def.js";
import {
  canvasActionsProblem,
  parseCanvasActions,
  withCanvasActionManifest,
} from "@stella/contracts/canvas-actions";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import type { DriveTurnFilesResult } from "./owner-store/domains/drive.js";
import type { OwnerInternalCall } from "./owner-store/registry.js";
import { driveBatchKey } from "@stella/contracts/backend/drive";

export const CLOUD_HTML_DRIVE_DIR = "outputs/html";
export const CLOUD_HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const MAX_HTML_BYTES = 6 * 1024 * 1024;

export type CloudHtmlToolContext = Readonly<{
  turnId: string;
  ownerInternal: OwnerInternalCall;
  driveRoot?: string;
  publishFiles: (
    writerKey: string,
    files: Array<{
      path: string;
      name: string;
      sizeBytes: number;
      contentType: string;
    }>,
  ) => void;
}>;

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
};

const failure = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  details: null,
  isError: true,
});

export const cloudHtmlDrivePath = (slug: string): string =>
  `${CLOUD_HTML_DRIVE_DIR}/${slug}.html`;

export const createCloudHtmlTool = (
  context: CloudHtmlToolContext,
): CloudCodeSourceAgentTool => ({
  name: HTML_TOOL_NAME,
  replay: "keyed",
  label: "Canvas",
  workingText: "Writing canvas",
  description: HTML_TOOL_DESCRIPTION,
  parameters: HTML_TOOL_PARAMETERS as unknown as TSchema,
  execute: async (toolCallId, params, signal) => {
    const args = (params ?? {}) as Record<string, unknown>;
    const rawSlug = typeof args.slug === "string" ? args.slug.trim() : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const authored = typeof args.html === "string" ? args.html : "";
    if (!title) return failure("title is required.");
    if (authored.length === 0) return failure("html is required.");
    const actionsProblem = canvasActionsProblem(args.actions);
    if (actionsProblem) return failure(actionsProblem);
    const actions = parseCanvasActions(args.actions);
    const html = withCanvasActionManifest(authored, actions);

    const slug = htmlCanvasSlug(rawSlug, title);
    const bytes = new TextEncoder().encode(html);
    if (bytes.byteLength > MAX_HTML_BYTES) {
      return failure(
        `The canvas is ${bytes.byteLength} bytes; keep it under ${MAX_HTML_BYTES}.`,
      );
    }
    const path = context.driveRoot
      ? `${context.driveRoot}/${cloudHtmlDrivePath(slug)}`
      : cloudHtmlDrivePath(slug);
    const name = `${slug}.html`;
    let result: DriveTurnFilesResult;
    try {
      signal?.throwIfAborted();
      result = (await context.ownerInternal("drive.turnFiles", {
        turnId: context.turnId,
        hydratesDrive: false,
        source: "html",
        batchKey: driveBatchKey(toolCallId),
        files: [
          {
            path,
            name,
            sizeBytes: bytes.byteLength,
            contentType: CLOUD_HTML_CONTENT_TYPE,
            contentBase64: encodeBase64(bytes),
          },
        ],
      })) as DriveTurnFilesResult;
    } catch (error) {
      return failure(
        `Canvas could not be saved: ${error instanceof Error ? error.message : "the drive did not respond."}`,
      );
    }
    const stored = result.files.some((file) => file.path === path && file.stored);
    if (!stored) {
      return failure(
        `Canvas could not be saved: ${result.skipped[0]?.reason ?? "the drive did not store it."}`,
      );
    }
    const createdAt = Date.now();
    context.publishFiles(`html:${toolCallId}`, [
      { path, name, sizeBytes: bytes.byteLength, contentType: CLOUD_HTML_CONTENT_TYPE },
    ]);
    let link: SavedCanvasShare | null = null;
    try {
      // The link is this Drive page's own, by its full path, like the one its viewer's Share finds.
      link = (await context.ownerInternal("shares.saveCanvas", {
        document: shareDocumentId({ kind: "drive", path }),
        html: withCanvasActionManifest(authored, []),
        title,
      })) as SavedCanvasShare;
    } catch {
      link = null;
    }
    return {
      content: [
        {
          type: "text",
          text: link
            ? `Canvas "${title}" opened; link ${link.url} (${link.visibility === "public" ? "public" : "private"}).`
          : `Canvas "${title}" opened; saved at ${path}.`,
        },
      ],
      details: {
        filePath: path,
        slug,
        title,
        createdAt,
        bytes: bytes.byteLength,
        driveBacked: true,
        ...(actions.length > 0 ? { actions: actions.map((action) => action.id) } : {}),
        ...(link ? { shareUrl: link.url, shareVisibility: link.visibility } : {}),
      },
    };
  },
});
