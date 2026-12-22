import { cloudViewLinks } from "./publish-cloud-files.js";
import type { TSchema } from "@sinclair/typebox";
import { htmlViewProblems, isHtmlViewSource } from "@stella/views/html-view";
import { indexedViewKind, isViewKind, viewIndexId, type IndexedViewSource, type RemovedViewResult, type ViewIndexSetDataResult } from "@stella/contracts/backend/view-index";
import type { ViewSaved } from "@stella/contracts/backend/view-storage";
import { SHOWN_ARGS_KEY } from "@stella/contracts/code-nested-tools";
import { ViewReviews, reviewConflict } from "@stella/views/review";
import { compileView, lintView, isRuneViewSource } from "@stella/views/compile";
import { ViewEditError, applyViewEdits, viewEditsOf, viewEditsSummary, viewSourceReadout } from "@stella/views/edits";
import { iconProblems } from "@stella/views/icons";
import { conversationViewRelPath, viewDataPath, viewFileName } from "@stella/views/paths";
import { htmlCanvasSlug } from "@stella/runtime/kernel/tools/defs/html-def.js";
import {
  VIEW_TOOL_DESCRIPTION,
  VIEW_TOOL_NAME,
  VIEW_TOOL_PARAMETERS,
  removeViewError,
  removedViewText,
  viewSavedValues,
} from "@stella/runtime/kernel/tools/defs/view-def.js";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import type { DriveTurnFilesResult } from "./owner-store/domains/drive.js";
import type { OwnerInternalCall } from "./owner-store/registry.js";
import { driveBatchKey } from "@stella/contracts/backend/drive";
import { VIEW_CARD_MAX_DATA_BYTES } from "@stella/contracts/view-card";
import { viewShotNote } from "@stella/views/shot";
import type { CloudViewShotOutcome } from "./cloud-view-shot.js";

export const CLOUD_VIEW_DRIVE_DIR = "outputs/views";
const SOURCE_CONTENT_TYPE = "text/plain; charset=utf-8";
const DATA_CONTENT_TYPE = "application/json";
const MAX_VIEW_BYTES = 256 * 1024;
const MAX_DATA_BYTES = 1024 * 1024;

export type CloudViewToolContext = Readonly<{
  turnId: string;
  reviews: ViewReviews;
  conversationId: string;
  ownerInternal: OwnerInternalCall;
  publishLinks?: (paths: Set<string>) => Promise<void>;
  shoot?: (view: { title: string; source: string; data?: unknown }) => Promise<CloudViewShotOutcome>;
  task?: { agentId?: string; agentTitle?: () => Promise<string | undefined> };
}>;

const failure = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  details: null,
  isError: true,
});

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

export const cloudViewDrivePath = (conversationId: string, slug: string): string =>
  conversationId.trim() ? conversationViewRelPath(conversationId.trim(), slug) : `${CLOUD_VIEW_DRIVE_DIR}/${slug}.view.tsx`;

export const viewSourceProblems = async (source: string, fileName: string): Promise<{ problems: string[]; misused: string[]; notice: string }> => {
  if (isHtmlViewSource(source)) return { problems: htmlViewProblems(source), misused: [], notice: "" };
  const lines = source.split("\n");
  const withLine = (text: string, line: number | undefined) => {
    const code = line ? lines[line - 1]?.trim() : "";
    return code ? `${text}\n    ${line} | ${code.length > 160 ? `${code.slice(0, 160)}…` : code}` : text;
  };
  const problems = [...lintView(source), ...iconProblems(source)].map((p) => withLine(`line ${p.line ?? "?"}: ${p.message}`, p.line));
  const compiled = compileView(source, fileName);
  if (!compiled.ok) {
    problems.unshift(
      withLine(`line ${compiled.error.line ?? "?"}${compiled.error.column ? `:${compiled.error.column}` : ""}: ${compiled.error.message}`, compiled.error.line),
    );
  }
  const { viewTypeProblems, viewPropsNotice } = await import("@stella/views/typecheck");
  const misused = (await viewTypeProblems(source)).map((p) => withLine(`line ${p.line}: ${p.message}`, p.line));
  return { problems, misused, notice: viewPropsNotice(misused) };
};

async function updateCloudViewData(context: CloudViewToolContext, toolCallId: string, slugArg: string, data: unknown, signal: AbortSignal | undefined) {
  const slug = htmlCanvasSlug(slugArg, slugArg);
  const dataBytes = new TextEncoder().encode(JSON.stringify(data, null, 2));
  if (dataBytes.byteLength > MAX_DATA_BYTES) return failure(`The data is ${dataBytes.byteLength} bytes; keep it under ${MAX_DATA_BYTES}.`);
  const createdAt = Date.now();
  let updated: ViewIndexSetDataResult;
  try {
    updated = (await context.ownerInternal("viewIndex.setData", { conversationId: context.conversationId, slug, data, createdAt })) as ViewIndexSetDataResult;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure(/no view with slug/u.test(message) ? `This chat has no view with slug "${slug}". Write the view with title and source first; data alone updates a view that exists.` : `The view's data couldn't be updated: ${message}`);
  }
  signal?.throwIfAborted();
  const filePath = cloudViewDrivePath(context.conversationId, slug);
  const dataPath = viewDataPath(filePath);
  try {
    await context.ownerInternal("drive.turnFiles", {
      turnId: context.turnId,
      hydratesDrive: false,
      source: "view",
      batchKey: driveBatchKey(`${toolCallId}:data`),
      files: [{ path: dataPath, name: viewFileName(dataPath), sizeBytes: dataBytes.byteLength, contentType: DATA_CONTENT_TYPE, contentBase64: encodeBase64(dataBytes) }],
    });
  } catch {
    // The live data is what the devices show; only the Drive copy lags.
  }
  const title = updated.title || slug;
  const text = updated.updated
    ? `View "${title}" has the new data: every open copy (phone, web chat, desktop, a shared link on reload) shows it now, with its code and saved values unchanged.${context.task ? ` Name it in your report by its slug "${slug}" when it matters.` : ""}`
    : `View "${title}" already had newer data, so this older data changed nothing.`;
  return {
    content: [{ type: "text" as const, text }],
    details: { filePath: updated.filePath || filePath, slug, title, createdAt: updated.dataAt, dataOnly: true },
  };
}

export const createCloudViewTool = (context: CloudViewToolContext): CloudCodeSourceAgentTool => ({
  name: VIEW_TOOL_NAME,
  replay: context.task ? "unsafe" : "keyed",
  label: "View",
  workingText: "Writing view",
  description: VIEW_TOOL_DESCRIPTION,
  parameters: VIEW_TOOL_PARAMETERS as unknown as TSchema,
  execute: async (toolCallId, params, signal) => {
    const scope = JSON.stringify([context.conversationId, context.turnId, context.task?.agentId]);
    const review = context.reviews.resolve(scope, (params ?? {}) as Record<string, unknown>);
    if ("error" in review) return failure(review.error);
    let args = review.args;
    let title = typeof args.title === "string" ? args.title.trim() : "";
    let source = typeof args.source === "string" ? args.source : "";
    const slugArg = typeof args.slug === "string" ? args.slug.trim() : "";
    if (args.kind !== undefined && !isViewKind(args.kind)) return failure('kind is "app" or "view".');
    const kind = isViewKind(args.kind) ? args.kind : undefined;
    if (args.helper !== undefined && args.helper !== null) return failure("A helper runs only in a desktop App on the user's computer: make it from a task on that computer.");
    let moved = "";
    if (args.remove === true) {
      if (!slugArg) return failure("slug is required with remove: it names the view or App to remove.");
      const wanted = htmlCanvasSlug(slugArg, slugArg);
      try {
        const removed = (await context.ownerInternal("viewIndex.removeView", { conversationId: context.conversationId, slug: wanted })) as RemovedViewResult;
        return { content: [{ type: "text" as const, text: removedViewText(removed) }], details: { slug: wanted, removed: removed.removed, id: removed.id, kind: removed.kind } };
      } catch (error) {
        return failure(removeViewError(wanted, error));
      }
    }
    if (args.saved !== undefined && args.saved !== false) {
      if (!slugArg) return failure("slug is required with saved.");
      const answer = await viewSavedValues(
        async (request) => (await context.ownerInternal("viewStorage.saved", request)) as ViewSaved,
        context.conversationId,
        htmlCanvasSlug(slugArg, slugArg),
        args.saved,
      );
      return "error" in answer ? failure(answer.error) : { content: [{ type: "text" as const, text: answer.result }], details: answer.details };
    }    if (args.read === true) {
      if (!slugArg) return failure("slug is required with read.");
      const wanted = htmlCanvasSlug(slugArg, slugArg);
      let found: IndexedViewSource | null;
      try {
        found = (await context.ownerInternal("viewIndex.get", { id: viewIndexId(context.conversationId, wanted) })) as IndexedViewSource | null;
      } catch (error) {
        return failure(`The view's source couldn't be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!found) return failure(`This chat has no view with slug "${wanted}".`);
      const text = viewSourceReadout({ slug: wanted, title: found.title, source: found.source, kind: indexedViewKind(found), hasData: found.data !== undefined });
      return { content: [{ type: "text" as const, text }], details: { slug: wanted, read: true } };
    }
    const editsArg = args.edits ?? args.patch;
    let authored: ((start: number, end: number) => boolean) | undefined;
    let edited: { counts: number[]; snippets: string[] } | null = null;
    let savedData: { data?: unknown } | undefined;
    if (editsArg !== undefined) {
      if (source.trim()) return failure("Give either source (the whole file) or edits, not both.");
      if (!slugArg) return failure("slug is required with edits: it names the view to change.");
      const wanted = htmlCanvasSlug(slugArg, title || slugArg);
      let current: IndexedViewSource | null;
      try {
        current = (await context.ownerInternal("viewIndex.get", { id: viewIndexId(context.conversationId, wanted) })) as IndexedViewSource | null;
      } catch (error) {
        return failure(`The view's current source couldn't be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!current) return failure(`This chat has no view with slug "${wanted}" to edit. Write it with title and source first.`);
      try {
        const patched = applyViewEdits(current.source, viewEditsOf(editsArg), true);
        authored = patched.authored;
        source = patched.source;
        edited = { counts: patched.counts, snippets: patched.snippets };
      } catch (error) {
        if (error instanceof ViewEditError) return failure(`View "${current.title || wanted}" wasn't changed: ${error.message}`);
        throw error;
      }
      title ||= current.title || wanted;
      savedData = current.data !== undefined ? { data: current.data } : {};
      const { edits: _edits, patch: _patch, ...rest } = args;
      args = { ...rest, slug: wanted, title, source };
    }
    const original = args;
    const links = await cloudViewLinks({ conversationId: context.conversationId, threadId: context.task?.agentId }, source, args.data, authored);
    const rewritten = links.changed;
    if (rewritten) {
      source = links.source;
      args = { ...args, source, ...(args.data !== undefined ? { data: links.data } : {}) };
    }
    if (!source.trim() && slugArg && args.data !== undefined) {
      if (links.paths.size) await context.publishLinks?.(links.paths);
      return await updateCloudViewData(context, toolCallId, slugArg, args.data, signal);
    }
    if (context.task && !source.trim()) return failure("source is required.");
    let shown: IndexedViewSource | null = null;
    if (!source.trim() && slugArg) {
      const wanted = htmlCanvasSlug(slugArg, title || slugArg);
      try {
        shown = (await context.ownerInternal("viewIndex.get", { id: viewIndexId(context.conversationId, wanted) })) as IndexedViewSource | null;
      } catch {
        shown = null;
      }
      if (!shown) return failure(`This chat has no view with slug "${wanted}". Give the slug a task reported, or write the view with title and source.`);
      title ||= shown.title;
      source = shown.source;
      args = { slug: wanted, title, source, ...(shown.data !== undefined ? { data: shown.data } : {}) };
      if (kind) {
        const list = kind === "app" ? "Apps" : "Views";
        try {
          await context.ownerInternal("viewIndex.setKind", { id: viewIndexId(context.conversationId, wanted), kind });
          moved = ` It is in the user's ${list} now.`;
        } catch {
          moved = ` It couldn't be moved to ${list}.`;
        }
      }
    }
    if (!title) return failure("title is required.");
    if (!source.trim()) return failure("source is required.");
    const slug = htmlCanvasSlug(slugArg, title);
    const sourceBytes = new TextEncoder().encode(source);
    if (sourceBytes.byteLength > MAX_VIEW_BYTES) {
      return failure(`The view is ${sourceBytes.byteLength} bytes; keep it under ${MAX_VIEW_BYTES}. Keep data separate. For a large offline desktop game, use a pinned Rune game bundle (stella-views/GAME.md).`);
    }
    const hasData = args.data !== undefined;
    const dataBytes = hasData ? new TextEncoder().encode(JSON.stringify(args.data, null, 2)) : null;
    const cardDataBytes = context.task && hasData ? new TextEncoder().encode(JSON.stringify(args.data)).byteLength : 0;
    if (dataBytes && dataBytes.byteLength > MAX_DATA_BYTES) {
      return failure(`The data is ${dataBytes.byteLength} bytes; keep it under ${MAX_DATA_BYTES}.`);
    }
    if (cardDataBytes > VIEW_CARD_MAX_DATA_BYTES) {
      return failure(`The data is ${cardDataBytes} bytes as JSON; a task's view keeps it under ${VIEW_CARD_MAX_DATA_BYTES}. Trim it, or have the view fetch the rest.`);
    }

    const filePath = cloudViewDrivePath(context.conversationId, slug);
    const dataPath = viewDataPath(filePath);
    const { problems: broken, misused, notice } = await viewSourceProblems(source, `${slug}.view.tsx`);
    if (broken.length > 0) {
      const problems = [...broken, ...misused];
      return failure(
        edited
          ? `View "${title}" wasn't saved: with these edits it has problems.\n${problems.join("\n")}\nNone of the edits were applied; the view is as it was. Fix them and call view again (the line numbers are of the source with the edits).`
          : `View "${title}" wasn't saved: it has problems.\n${problems.join("\n")}\nFix the source and call view again with the whole file; the user's devices keep its last good version until then.`,
      );
    }

    const rune = isRuneViewSource(source);
    let isNew = !shown && !edited;
    if (isNew && !review.id && (rune || (!hasData && context.shoot))) {
      try {
        const existing = (await context.ownerInternal("viewIndex.get", { id: viewIndexId(context.conversationId, slug) })) as IndexedViewSource | null;
        isNew = !existing;
        savedData = existing?.data !== undefined ? { data: existing.data } : {};
      } catch {
        savedData = {};
      }
    }
    if (review.id && !isNew) return failure(reviewConflict);
    const drawnData = hasData ? { data: args.data } : (savedData ?? {});
    const pictured: CloudViewShotOutcome | null =
      shown || (review.id && !review.recheck) || (rune && !isNew) || !context.shoot
        ? null
        : await context
            .shoot({ title, source, ...drawnData })
            .catch((error: unknown) => ({ missing: `the cloud couldn't draw it (${error instanceof Error ? error.message : String(error)})` }));
    signal?.throwIfAborted();
    if (review.id) {
      try {
        if (await context.ownerInternal("viewIndex.get", { id: viewIndexId(context.conversationId, slug) })) return failure(reviewConflict);
      } catch (error) {
        return failure(`Couldn't check for a newer version. Retry with the same review id: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const shot = !review.id && pictured && "shot" in pictured ? pictured.shot : null;
    const picture = shot ? [{ type: "image" as const, data: shot.image, mimeType: shot.mimeType }] : [];
    let warning = "";
    if (rune && isNew) {
      const checked = context.reviews.check(scope, slug, original, review.id, pictured);
      if (checked.error) return { ...failure(checked.error), details: { viewReview: true } };
      if (checked.note) return { content: [{ type: "text", text: checked.note + notice }, ...picture], details: { viewReview: true } };
      warning = checked.warning ?? "";
    }
    if (shot?.problem) {
      const line = shot.problem.line ? source.split("\n")[shot.problem.line - 1]?.trim() : "";
      const where = line ? `\n    ${shot.problem.line} | ${line.length > 160 ? `${line.slice(0, 160)}…` : line}` : "";
      return {
        content: [
          {
            type: "text" as const,
            text: `View "${title}" wasn't saved: ${edited ? "with these edits it" : "it"} showed an error when it drew.\n${shot.problem.phase}: ${shot.problem.message}${where}\n${edited ? "None of the edits were applied; the view is as it was. " : ""}Fix it and call view again; the user's devices keep its last good version until then. The picture attached is what the user would have seen.`,
          },
          ...picture,
        ],
        details: null,
        isError: true,
      };
    }

    if (review.id && !context.reviews.finish(review.id)) return failure(reviewConflict);
    if (links.paths.size) await context.publishLinks?.(links.paths);
    const files = [
      {
        path: filePath,
        name: `${slug}.view.tsx`,
        sizeBytes: sourceBytes.byteLength,
        contentType: SOURCE_CONTENT_TYPE,
        contentBase64: encodeBase64(sourceBytes),
      },
      ...(dataBytes
        ? [
            {
              path: dataPath,
              name: viewFileName(dataPath),
              sizeBytes: dataBytes.byteLength,
              contentType: DATA_CONTENT_TYPE,
              contentBase64: encodeBase64(dataBytes),
            },
          ]
        : []),
    ];
    let saved = false;
    try {
      signal?.throwIfAborted();
      const result = (await context.ownerInternal("drive.turnFiles", {
        turnId: context.turnId,
        hydratesDrive: false,
        source: "view",
        batchKey: driveBatchKey(toolCallId),
        files,
      })) as DriveTurnFilesResult;
      saved = result.files.some((file) => file.path === filePath && file.stored);
    } catch {
      saved = false;
    }
    signal?.throwIfAborted();

    const createdAt = shown?.updatedAt ?? Date.now();
    const version = {
      conversationId: context.conversationId,
      filePath,
      slug,
      title,
      source,
      ...(hasData ? { data: args.data } : {}),
      createdAt,
      ...(kind ? { kind } : {}),
    };
    const reviewed = Boolean(review.id);
    if (context.task) return await publishTaskView(context, version, { saved, reviewed, shot, pictured, misused, notice, warning, edited, picture, bytes: sourceBytes.byteLength, args });
    if (!shown) {
      try {
        await context.ownerInternal("viewIndex.record", version);
      } catch {
        // The version still reaches the devices through this call; only the Apps list misses it.
      }
    }
    const where = saved ? ` A copy is in their Drive at ${filePath}${hasData ? ` (data in ${slug}.data.json)` : ""}.` : "";
    const drawn = shot
      ? ` The cloud browser drew it as the web chat does.`
      : pictured && "missing" in pictured
        ? ` (No picture of it this time: ${pictured.missing}; a runtime error shows on the card.)`
        : shown || reviewed || (rune && !isNew)
          ? ""
          : " Nothing draws it in the cloud here, so there is no on-screen check; a runtime error shows on the card.";
    const text = `View "${title}" compiled${misused.length ? "" : " cleanly"} and is sent to the user's devices: it runs live on their phone, in the web chat and in Stella's desktop app, as a card in this reply that opens full size.${where}${drawn} To change it, call view again with slug "${slug}" and edits, or the whole new file: open copies swap to it and keep their state.${moved}${edited ? viewEditsSummary(edited) : ""}${notice}${shot ? `\n${viewShotNote(shot).trim()}` : ""}`;
    return {
      content: [{ type: "text", text: warning ? `${text}\n${warning}` : text }, ...picture],
      details: {
        filePath,
        slug,
        title,
        createdAt,
        ...(kind ? { kind } : {}),
        bytes: sourceBytes.byteLength,
        ...(saved ? { drivePath: filePath } : {}),
        ...(warning ? { viewWarning: warning } : {}),
        ...(shown || edited || reviewed || rewritten ? { [SHOWN_ARGS_KEY]: args } : {}),
      },
    };
  },
});

type CloudViewShot = Extract<CloudViewShotOutcome, { shot: unknown }>["shot"];

type ViewVersion = {
  conversationId: string;
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  kind?: "view" | "app";
};

async function publishTaskView(
  context: CloudViewToolContext,
  version: ViewVersion,
  outcome: {
    saved: boolean;
    reviewed: boolean;
    warning: string;
    shot: CloudViewShot | null;
    pictured: CloudViewShotOutcome | null;
    misused: string[];
    notice: string;
    edited: { counts: number[]; snippets: string[] } | null;
    picture: { type: "image"; data: CloudViewShot["image"]; mimeType: CloudViewShot["mimeType"] }[];
    bytes: number;
    args: Record<string, unknown>;
  },
) {
  const { slug, title, filePath } = version;
  const agentId = context.task?.agentId;
  let reached: string;
  let kept = true;
  if (agentId) {
    const agentTitle = (await context.task?.agentTitle?.().catch(() => undefined))?.trim().slice(0, 200);
    try {
      const result = (await context.ownerInternal("conversations.publishView", {
        ...version,
        agentId,
        ...(agentTitle ? { agentTitle } : {}),
      })) as { posted: boolean };
      kept = result.posted;
      reached = result.posted
        ? " It is kept for the user on every device but isn't in their chat."
        : " It couldn't reach the user's devices just now (their account isn't taking changes); call view again with it shortly, or it won't be in their Apps or Views.";
    } catch (error) {
      ({ reached, kept } = await listTaskView(context, version, error));
    }
  } else {
    ({ reached, kept } = await listTaskView(context, version, null));
  }
  const where = outcome.saved ? ` A copy is in their Drive at ${filePath}${version.data !== undefined ? ` (data in ${slug}.data.json)` : ""}.` : "";
  const drawn = outcome.shot
    ? " The cloud browser drew it as the user's devices do."
    : outcome.pictured && "missing" in outcome.pictured
      ? ` (No picture of it this time: ${outcome.pictured.missing}; a runtime error shows only on the user's devices.)`
      : outcome.reviewed || (outcome.edited && isRuneViewSource(version.source))
        ? ""
        : " Nothing draws it in the cloud here, so a runtime error shows only on the user's devices.";
  const text = `View "${title}" compiled${outcome.misused.length ? "" : " cleanly"}.${reached}${kept ? ` Name it in your report by its slug "${slug}"; Stella shows it in the chat when it helps.` : ""}${where}${drawn} To change it, call view again with slug "${slug}" and edits, or the whole new file: open copies swap to it and keep their state.${outcome.edited ? viewEditsSummary(outcome.edited) : ""}${outcome.notice}${outcome.shot ? `\n${viewShotNote(outcome.shot).trim()}` : ""}`;
  return {
    content: [{ type: "text" as const, text: outcome.warning ? `${text}\n${outcome.warning}` : text }, ...outcome.picture],
    details: {
      filePath,
      slug,
      title,
      createdAt: version.createdAt,
      bytes: outcome.bytes,
      ...(outcome.saved ? { drivePath: filePath } : {}),
      ...(outcome.warning ? { viewWarning: outcome.warning } : {}),
      ...(outcome.edited || outcome.reviewed ? { [SHOWN_ARGS_KEY]: outcome.args } : {}),
    },
  };
}

async function listTaskView(context: CloudViewToolContext, version: ViewVersion, cardError: unknown): Promise<{ reached: string; kept: boolean }> {
  try {
    await context.ownerInternal("viewIndex.record", version);
    return { reached: " It is kept for the user on every device but isn't in their chat.", kept: true };
  } catch (error) {
    const why = (cardError ?? error) instanceof Error ? ((cardError ?? error) as Error).message : String(cardError ?? error);
    return { reached: ` It couldn't reach the user's devices (${why}); call view again with it, or it won't be in their Apps or Views.`, kept: false };
  }
}
