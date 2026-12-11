// The orchestrator's `view` tool in the cloud (a phone-only or web-only user, or no computer of
// theirs holding the chat). The user's devices run the view themselves, each reading the newest
// source of every view from this call's arguments in the conversation (@stella/views/conversation).
// So the tool checks the source with the same compiler and lint the devices use, has the cloud
// browser draw its first screen (cloud-view-shot.ts) so the model sees what it made, keeps a copy in
// the user's Drive, and says honestly where it shows.
// A task in the cloud (`task`) uses the same tool, as one on the desktop does: each good version goes
// into the user's chat as a view card no chat shows by itself (`conversations.publishView`, which also
// lists it in Apps or Views), and Stella shows it by its slug when she chooses.
import type { TSchema } from "@sinclair/typebox";
import { indexedViewKind, isViewKind, viewIndexId, type IndexedViewSource, type ViewIndexSetDataResult } from "@stella/contracts/backend/view-index";
import { SHOWN_ARGS_KEY } from "@stella/contracts/code-nested-tools";
import { compileView, lintView } from "@stella/views/compile";
import { ViewEditError, applyViewEdits, viewEditsOf, viewEditsSummary, viewSourceReadout } from "@stella/views/edits";
import { iconProblems } from "@stella/views/icons";
import { conversationViewRelPath, viewDataPath, viewFileName } from "@stella/views/paths";
import { htmlCanvasSlug } from "@stella/runtime/kernel/tools/defs/html-def.js";
import {
  VIEW_TOOL_DESCRIPTION,
  VIEW_TOOL_NAME,
  VIEW_TOOL_PARAMETERS,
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
/** The source rides in the conversation as the call's arguments, so it stays well under a journal row. */
const MAX_VIEW_BYTES = 256 * 1024;
const MAX_DATA_BYTES = 1024 * 1024;

export type CloudViewToolContext = Readonly<{
  turnId: string;
  /** Each chat keeps its views in a folder of its own, so the same slug in two chats is two views; with its slug, the view's name in the account's view index. */
  conversationId: string;
  ownerInternal: OwnerInternalCall;
  /** Draws the view's first screen in the cloud browser; absent where there is none. */
  shoot?: (view: { title: string; source: string; data?: unknown }) => Promise<CloudViewShotOutcome>;
  /**
   * A task's tool, not Stella's own: its views stay out of the chat until Stella shows them by slug.
   * `agentId` is the task's thread (its ledger says the View comes with its next message to Stella);
   * without one, the view is only listed for the user.
   */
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

/**
 * Compile, lint and icon problems in a view's source (`problems`, which stop it being saved) and
 * props the kit's types don't allow (`misused`, which it runs without), as the model should read them.
 */
export const viewSourceProblems = async (source: string, fileName: string): Promise<{ problems: string[]; misused: string[]; notice: string }> => {
  const lines = source.split("\n");
  // Each problem with the line it points at, so the model sees what to change.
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
  // TypeScript loads on the first view an isolate checks, not with the worker.
  const { viewTypeProblems, viewPropsNotice } = await import("@stella/views/typecheck");
  const misused = (await viewTypeProblems(source)).map((p) => withLine(`line ${p.line}: ${p.message}`, p.line));
  return { problems, misused, notice: viewPropsNotice(misused) };
};

/**
 * `view({ slug, data })`: replaces a view's live data in the account's view index, which every device
 * showing it watches, so it swaps to the new data at once with its code and saved state as they were.
 */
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
  // The Drive copy's data file follows, so a download has what the view shows.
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
  // Stella's call is the view's version (devices run it from the call); a task's call posts a card of
  // its own, so running it again would post another version over a newer one, as on the desktop.
  replay: context.task ? "unsafe" : "keyed",
  label: "View",
  workingText: "Writing view",
  description: VIEW_TOOL_DESCRIPTION,
  parameters: VIEW_TOOL_PARAMETERS as unknown as TSchema,
  execute: async (toolCallId, params, signal) => {
    let args = (params ?? {}) as Record<string, unknown>;
    let title = typeof args.title === "string" ? args.title.trim() : "";
    let source = typeof args.source === "string" ? args.source : "";
    const slugArg = typeof args.slug === "string" ? args.slug.trim() : "";
    if (args.kind !== undefined && !isViewKind(args.kind)) return failure('kind is "app" or "view".');
    const kind = isViewKind(args.kind) ? args.kind : undefined;
    // A local helper runs on the user's computer, beside an App a task made there.
    if (args.helper !== undefined && args.helper !== null) return failure("A helper runs only in a desktop App on the user's computer: make it from a task on that computer.");
    let moved = "";
    // Surgical edits to a view that exists: its newest source (the account's view index has it,
    // whichever device wrote it) with each edit applied, then checked and saved as a whole file is.
    // The newest source of a view, wherever it was made, to edit it from; nothing changes.
    if (args.read === true) {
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
    let edited: { counts: number[]; snippets: string[] } | null = null;
    // The data the view already has: a save without data keeps it (viewIndex keeps it on a source-only
    // save), so the picture draws with it too. Undefined while not read yet.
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
        const patched = applyViewEdits(current.source, viewEditsOf(editsArg));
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
    // New data for a view that already exists, with no source: its code and saved state stay.
    if (!source.trim() && slugArg && args.data !== undefined) return await updateCloudViewData(context, toolCallId, slugArg, args.data, signal);
    // A view that already exists (a task's, or an earlier one of Stella's) is shown by its slug alone.
    // Only Stella shows views in the chat: a task names its view in its report instead.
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
      // Showing it with a kind moves it there for the user.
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
      return failure(`The view is ${sourceBytes.byteLength} bytes; keep it under ${MAX_VIEW_BYTES}. Put bulky data in \`data\` instead.`);
    }
    const hasData = args.data !== undefined;
    const dataBytes = hasData ? new TextEncoder().encode(JSON.stringify(args.data, null, 2)) : null;
    // A task's version rides to the chat in a view card, which holds less data than Stella's own call.
    // (The card holds it as compact JSON; the Drive copy is pretty-printed.)
    const cardDataBytes = context.task && hasData ? new TextEncoder().encode(JSON.stringify(args.data)).byteLength : 0;
    if (dataBytes && dataBytes.byteLength > MAX_DATA_BYTES) {
      return failure(`The data is ${dataBytes.byteLength} bytes; keep it under ${MAX_DATA_BYTES}.`);
    }
    if (cardDataBytes > VIEW_CARD_MAX_DATA_BYTES) {
      return failure(`The data is ${cardDataBytes} bytes as JSON; a task's view keeps it under ${VIEW_CARD_MAX_DATA_BYTES}. Trim it, or have the view fetch the rest.`);
    }

    const filePath = cloudViewDrivePath(context.conversationId, slug);
    const dataPath = viewDataPath(filePath);
    // A view that wouldn't compile fails the call (it throws in `code`), so the model fixes it before
    // it moves on; nothing is saved, and the user's devices keep its last good version.
    const { problems: broken, misused, notice } = await viewSourceProblems(source, `${slug}.view.tsx`);
    if (broken.length > 0) {
      const problems = [...broken, ...misused];
      return failure(
        edited
          ? `View "${title}" wasn't saved: with these edits it has problems.\n${problems.join("\n")}\nNone of the edits were applied; the view is as it was. Fix them and call view again (the line numbers are of the source with the edits).`
          : `View "${title}" wasn't saved: it has problems.\n${problems.join("\n")}\nFix the source and call view again with the whole file; the user's devices keep its last good version until then.`,
      );
    }

    // Its first screen as the user will see it, so the model sees what it made (and fixes what only
    // shows on screen). A view that shows an error when it draws isn't saved, as on the desktop.
    // (One shown by its slug is already made: no picture.) It draws with the data the saved view will
    // have: the new data, or else what the view already has, which the save keeps (and doesn't rewrite).
    if (!hasData && !shown && context.shoot && savedData === undefined) {
      try {
        const existing = (await context.ownerInternal("viewIndex.get", { id: viewIndexId(context.conversationId, slug) })) as IndexedViewSource | null;
        savedData = existing?.data !== undefined ? { data: existing.data } : {};
      } catch {
        savedData = {};
      }
    }
    const drawnData = hasData ? { data: args.data } : (savedData ?? {});
    const pictured: CloudViewShotOutcome | null =
      shown || !context.shoot
        ? null
        : await context
            .shoot({ title, source, ...drawnData })
            .catch((error: unknown) => ({ missing: `the cloud couldn't draw it (${error instanceof Error ? error.message : String(error)})` }));
    signal?.throwIfAborted();
    const shot = pictured && "shot" in pictured ? pictured.shot : null;
    const picture = shot ? [{ type: "image" as const, data: shot.image, mimeType: shot.mimeType }] : [];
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

    // The Drive copy lets the user keep, download or move it; the devices run it from the conversation.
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

    // A view shown by its slug keeps its version's time, so every device's history has it once.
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
    if (context.task) return await publishTaskView(context, version, { saved, shot, pictured, misused, notice, edited, picture, bytes: sourceBytes.byteLength, args });
    // Apps on every device lists it (and a shared link follows it) from the account's view index.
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
        : shown
          ? ""
          : " Nothing draws it in the cloud here, so there is no on-screen check; a runtime error shows on the card.";
    const text = `View "${title}" compiled${misused.length ? "" : " cleanly"} and is sent to the user's devices: it runs live on their phone, in the web chat and in Stella's desktop app, as a card in this reply that opens full size.${where}${drawn} To change it, call view again with slug "${slug}" and edits, or the whole new file: open copies swap to it and keep their state.${moved}${edited ? viewEditsSummary(edited) : ""}${notice}${shot ? `\n${viewShotNote(shot).trim()}` : ""}`;
    return {
      content: [{ type: "text", text }, ...picture],
      details: {
        filePath,
        slug,
        title,
        createdAt,
        bytes: sourceBytes.byteLength,
        ...(saved ? { drivePath: filePath } : {}),
        // The chat records the call with the source it showed, so every device runs it from this reply.
        // Edits likewise record the whole new source in place of the edits.
        ...(shown || edited ? { [SHOWN_ARGS_KEY]: args } : {}),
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

/**
 * A task's good version: into the chat it works for as a view card that no chat shows by itself
 * (Stella shows it by its slug), listed in the user's Apps or Views on every device. As on the
 * desktop, the task's own call doesn't put it in the chat.
 */
async function publishTaskView(
  context: CloudViewToolContext,
  version: ViewVersion,
  outcome: {
    saved: boolean;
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
      // Not posted: the account took no changes just then (it is being reset or moved), so nothing was kept.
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
      : " Nothing draws it in the cloud here, so a runtime error shows only on the user's devices.";
  const text = `View "${title}" compiled${outcome.misused.length ? "" : " cleanly"}.${reached}${kept ? ` Name it in your report by its slug "${slug}"; Stella shows it in the chat when it helps.` : ""}${where}${drawn} To change it, call view again with slug "${slug}" and edits, or the whole new file: open copies swap to it and keep their state.${outcome.edited ? viewEditsSummary(outcome.edited) : ""}${outcome.notice}${outcome.shot ? `\n${viewShotNote(outcome.shot).trim()}` : ""}`;
  return {
    content: [{ type: "text" as const, text }, ...outcome.picture],
    details: {
      filePath,
      slug,
      title,
      createdAt: version.createdAt,
      bytes: outcome.bytes,
      ...(outcome.saved ? { drivePath: filePath } : {}),
      // Edits record the whole new source in place of the edits, as on the desktop.
      ...(outcome.edited ? { [SHOWN_ARGS_KEY]: outcome.args } : {}),
    },
  };
}

/** Without a card (no task thread, or the chat refused it), the view is still listed, so Stella can show it by slug. */
async function listTaskView(context: CloudViewToolContext, version: ViewVersion, cardError: unknown): Promise<{ reached: string; kept: boolean }> {
  try {
    await context.ownerInternal("viewIndex.record", version);
    return { reached: " It is kept for the user on every device but isn't in their chat.", kept: true };
  } catch (error) {
    const why = (cardError ?? error) instanceof Error ? ((cardError ?? error) as Error).message : String(cardError ?? error);
    return { reached: ` It couldn't reach the user's devices (${why}); call view again with it, or it won't be in their Apps or Views.`, kept: false };
  }
}
