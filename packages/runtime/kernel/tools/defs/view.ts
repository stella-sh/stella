import { ViewReviews, reviewConflict } from "@stella/views/review";
import path from "node:path";
import fs from "node:fs/promises";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { BackendClient } from "@stella/contracts/backend/client";
import { ViewEditError, applyViewEdits, viewEditsOf, viewEditsSummary, viewSourceReadout } from "@stella/views/edits";
import { awaitViewStatus, liveViewHost, readViewRestoreMark, readViewStatus, tellViewRestore, viewDataPath, viewFilePathFor, viewSourceHash } from "@stella/views/files";
import { isViewKind, viewIndexId, type IndexedViewSource, type RemovedViewResult, type ViewIndexSetDataResult, type ViewKind } from "@stella/contracts/backend/view-index";
import { SHOWN_ARGS_KEY } from "@stella/contracts/code-nested-tools";
import type { ToolContext, ToolDefinition } from "../types.js";
import { linkViewFiles, type ViewFilePublisher } from "./view-files.js";
import { htmlCanvasSlug } from "./html-def.js";
import { htmlViewProblems, isHtmlViewSource } from "@stella/views/html-view";
import { checkViewHelper, readViewHelper, tryViewHelper, viewHelperExists, viewHelperOf, writeViewHelper, type ViewHelperArgs } from "./view-helper.js";
import { VIEW_TOOL_DESCRIPTION, VIEW_TOOL_NAME, VIEW_TOOL_PARAMETERS, removeViewError, removedViewText, viewSavedValues, type ViewSavedCall } from "./view-def.js";
import { keepViewShot, shootViewHere, viewShotImage, viewShotText, withViewShot, type ViewShotOutcome } from "./view-shot.js";

export type PublishedView = {
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  kind?: ViewKind;
};

export type ViewPublisher = (view: PublishedView, context: ToolContext) => Promise<{ posted: boolean } | { error: string }>;

export type ViewIndexer = (view: PublishedView, context: ToolContext) => Promise<void>;

export type ViewKindSetter = (conversationId: string, slug: string, kind: ViewKind) => Promise<void>;

export type ViewLookup = (conversationId: string, slug: string) => Promise<IndexedViewSource | null>;

export type ViewShooter = (view: { slug: string; title: string; source: string; data?: unknown }) => Promise<ViewShotOutcome | null>;

export type ViewDataSetter = (args: { conversationId: string; slug: string; data: unknown; createdAt: number }) => Promise<ViewIndexSetDataResult>;

export type ViewRemover = (conversationId: string, slug: string) => Promise<RemovedViewResult>;

export type ViewToolOptions = {
  stellaDataDir: string;
  rendersHere: boolean;
  publish?: ViewPublisher;
  publishViewFiles?: ViewFilePublisher;
  index?: ViewIndexer;
  lookup?: ViewLookup;
  setKind?: ViewKindSetter;
  setData?: ViewDataSetter;
  remove?: ViewRemover;
  saved?: ViewSavedCall;
  statusWaitMs?: number;
  conversationId?: string;
  shoot?: ViewShooter;
};

const FIRST_RENDER_WAIT_MS = 3_000;

const withLine = (text: string, line: number | undefined, source: string): string => {
  if (!line) return text;
  const code = source.split("\n")[line - 1]?.trim();
  return code ? `${text}\n    ${line} | ${code.length > 160 ? `${code.slice(0, 160)}…` : code}` : text;
};

export { hostRendersViews } from "../views-env.js";

const brokenView = (title: string, problems: string[], why: string, edits = false): string =>
  `View "${title}" wasn't saved: ${why}.\n${problems.join("\n")}\n` +
  (edits
    ? "None of the edits were applied; the view is as it was. Fix them and call view again (the line numbers are of the source with the edits)."
    : "Fix the source and call view again with the whole file; an open view keeps its last good version until then.");

const writeWhole = async (file: string, text: string) => {
  await fs.writeFile(`${file}.tmp`, text, "utf8");
  await fs.rename(`${file}.tmp`, file);
};

const putBack = async (file: string, text: string | null) => {
  if (text === null) await fs.rm(file, { force: true });
  else await writeWhole(file, text);
};

export const cloudSessionViewPublisher =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewPublisher =>
  async (view, context) => {
    const auth = getCloudBackendAuth();
    if (!auth) return { error: "this computer isn't signed in to Stella Cloud" };
    const { conversationId, agentId } = context;
    if (!conversationId || !agentId) return { error: "this task has no chat to show it in" };
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken });
    const publish = (version: PublishedView) =>
      client.call("conversations.publishView", { conversationId, agentId, ...version });
    try {
      return await withoutKindOnOldServers(view, publish);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      client.dispose();
    }
  };

const utcClock = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

async function restoredSinceLastCall(dataDir: string, filePath: string, source: string, context: ToolContext) {
  const mark = await readViewRestoreMark(dataDir, filePath);
  if (!mark) return null;
  const who = context.agentType === AGENT_IDS.ORCHESTRATOR ? "orchestrator" : (context.agentId ?? context.agentType ?? "task");
  if (mark.told.includes(who)) return null;
  const current = await fs.readFile(filePath, "utf8").catch(() => null);
  if (current === null || viewSourceHash(current) !== mark.source || viewSourceHash(source) === mark.source) return null;
  await tellViewRestore(dataDir, filePath, mark.createdAt, who);
  return {
    error: `Not saved: the user restored this view to its version from ${utcClock(mark.restoredFrom)} (at ${utcClock(mark.createdAt)}), after the version your source is based on, so saving it would undo their restore. The file now holds the restored version:\n\n\`\`\`tsx\n${current}\n\`\`\`\n\nTo change the view, call view again with the whole file built on that source.`,
  };
}

export const cloudSessionViewIndexer =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewIndexer =>
  async (view, context) => {
    const auth = getCloudBackendAuth();
    const { conversationId } = context;
    if (!auth || !conversationId) return;
    const client = new BackendClient({
      baseUrl: auth.baseUrl,
      getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken,
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) }),
    });
    try {
      await withoutKindOnOldServers(view, (version) => client.call("viewIndex.record", { conversationId, ...version }));
    } finally {
      client.dispose();
    }
  };

const INDEX_TIMEOUT_MS = 15_000;

export const cloudSessionViewKindSetter =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewKindSetter =>
  async (conversationId, slug, kind) => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("this computer isn't signed in to Stella Cloud");
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken });
    try {
      await client.call("viewIndex.setKind", { id: viewIndexId(conversationId, slug), kind });
    } finally {
      client.dispose();
    }
  };

async function withoutKindOnOldServers<T>(view: PublishedView, send: (view: PublishedView) => Promise<T>): Promise<T> {
  try {
    return await send(view);
  } catch (error) {
    if (view.kind === undefined || !/\bkind is not allowed\b/u.test(error instanceof Error ? error.message : String(error))) throw error;
    const { kind: _kind, ...rest } = view;
    return await send(rest);
  }
}

export const cloudSessionViewDataSetter =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewDataSetter =>
  async (args) => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("this computer isn't signed in to Stella Cloud");
    if (!args.conversationId) throw new Error("this work has no chat");
    const client = new BackendClient({
      baseUrl: auth.baseUrl,
      getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken,
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) }),
    });
    try {
      return await client.call("viewIndex.setData", args);
    } finally {
      client.dispose();
    }
  };

export const cloudSessionViewRemover =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewRemover =>
  async (conversationId, slug) => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("this computer isn't signed in to Stella Cloud");
    const client = new BackendClient({
      baseUrl: auth.baseUrl,
      getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken,
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) }),
    });
    try {
      return await client.call("viewIndex.removeView", { conversationId, slug });
    } finally {
      client.dispose();
    }
  };

export const cloudSessionViewSaved =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewSavedCall =>
  async (args) => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("this computer isn't signed in to Stella Cloud");
    const client = new BackendClient({
      baseUrl: auth.baseUrl,
      getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken,
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) }),
    });
    try {
      return await client.call("viewStorage.saved", args);
    } finally {
      client.dispose();
    }
  };

export const cloudSessionViewLookup =
  (getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null): ViewLookup =>
  async (conversationId, slug) => {
    const auth = getCloudBackendAuth();
    if (!auth) return null;
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken });
    try {
      return await client.read("viewIndex.get", { id: viewIndexId(conversationId, slug) }, { timeoutMs: INDEX_TIMEOUT_MS });
    } finally {
      client.dispose();
    }
  };

type FoundView = { title: string; source: string; data?: unknown; createdAt: number };

async function findView(filePath: string, conversationId: string, slug: string, lookup: ViewLookup | undefined): Promise<FoundView | null> {
  const [local, indexed] = await Promise.all([
    fs
      .readFile(filePath, "utf8")
      .then(async (source) => {
        const [stat, dataText] = await Promise.all([
          fs.stat(filePath),
          fs.readFile(viewDataPath(filePath), "utf8").catch(() => null),
        ]);
        let data: unknown;
        try {
          data = dataText === null ? undefined : JSON.parse(dataText);
        } catch {
          data = undefined;
        }
        return { source, createdAt: Math.round(stat.mtimeMs), ...(data !== undefined ? { data } : {}) };
      })
      .catch(() => null),
    lookup && conversationId ? lookup(conversationId, slug).catch(() => null) : Promise.resolve(null),
  ]);
  if (indexed && (!local || local.source === indexed.source || indexed.updatedAt >= local.createdAt)) {
    return {
      title: indexed.title,
      source: indexed.source,
      createdAt: indexed.updatedAt,
      ...(indexed.data !== undefined ? { data: indexed.data } : local?.data !== undefined ? { data: local.data } : {}),
    };
  }
  return local ? { title: indexed?.title ?? "", ...local } : null;
}

const MAX_DATA_BYTES = 1024 * 1024;

async function removeView(remove: ViewRemover | undefined, conversationId: string, slugArg: string) {
  if (!slugArg) return { error: "slug is required with remove: it names the view or App to remove." };
  if (!remove) return { error: "Views can't be removed here: this computer isn't signed in to the user's Stella account." };
  const slug = htmlCanvasSlug(slugArg, slugArg);
  try {
    const removed = await remove(conversationId, slug);
    return { result: removedViewText(removed), details: { slug, removed: removed.removed, id: removed.id, kind: removed.kind } };
  } catch (error) {
    return { error: removeViewError(slug, error) };
  }
}

async function updateViewData(options: ViewToolOptions, slugArg: string, data: unknown, context: ToolContext) {
  const task = context.agentType !== AGENT_IDS.ORCHESTRATOR;
  const slug = htmlCanvasSlug(slugArg, slugArg);
  let text = JSON.stringify(data, null, 2);
  if (text === undefined) return { error: "data must be JSON." };
  let rewritten = false;
  if (options.publishViewFiles && Buffer.byteLength(text, "utf8") <= MAX_DATA_BYTES) {
    const linked = await linkViewFiles("", data, context, options.publishViewFiles);
    if ("error" in linked) return linked;
    rewritten = linked.changed;
    data = linked.data;
    if (rewritten) text = JSON.stringify(data, null, 2);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_DATA_BYTES) return { error: `The data is ${bytes} bytes; keep it under ${MAX_DATA_BYTES}.` };
  const { stellaDataDir } = options;
  const at = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
  const flat = path.join(stellaDataDir, "outputs", "views", `${slug}.view.tsx`);
  const exists = async (file: string) => fs.access(file).then(() => true, () => false);
  const local = (await exists(at)) ? at : at !== flat && (await exists(flat)) ? flat : null;
  const createdAt = Date.now();
  let cloud: ViewIndexSetDataResult | null = null;
  let cloudError: string | null = null;
  if (options.setData) {
    try {
      cloud = await options.setData({ conversationId: context.conversationId ?? "", slug, data, createdAt });
    } catch (error) {
      cloudError = error instanceof Error ? error.message : String(error);
    }
  } else {
    cloudError = "this computer isn't signed in to Stella Cloud";
  }
  if (!local && !cloud) {
    return {
      error:
        cloudError && !/no view with slug/u.test(cloudError)
          ? `The data for "${slug}" couldn't be saved: ${cloudError}.`
          : `This chat has no view with slug "${slug}". Write the view with title and source first; data alone updates a view that exists.`,
    };
  }
  if (local && (cloud?.updated ?? true)) await writeWhole(viewDataPath(local), text);
  const filePath = local ?? cloud!.filePath;
  const title = cloud?.title || slug;
  const everywhere = cloud
    ? cloud.updated
      ? " Every device showing it (phone, web chat, other computers, a shared link on reload) swaps to it now."
      : " The account already had newer data for it, so other devices keep that."
    : ` It couldn't reach the user's other devices (${cloudError}).`;
  const result = `View "${title}" has the new data${local ? ` (${slug}.data.json beside it here)` : ""}, with its code and saved values unchanged.${everywhere}${task ? ` Name it in your report by its slug "${slug}" when it matters.` : ""}`;
  return { result, details: { filePath, slug, title, createdAt: cloud?.dataAt ?? createdAt, dataOnly: true, ...(rewritten ? { [SHOWN_ARGS_KEY]: { slug, data } } : {}) } };
}

export const createViewTool = (options: ViewToolOptions): ToolDefinition => {
  const { stellaDataDir } = options;
  const reviews = new ViewReviews();
  return {
    name: VIEW_TOOL_NAME,
    replay: "unsafe",
    agentTypes: [AGENT_IDS.ORCHESTRATOR, AGENT_IDS.GENERAL],
    description: VIEW_TOOL_DESCRIPTION,
    parameters: VIEW_TOOL_PARAMETERS,
    execute: async (rawArgs, callerContext) => {
      const context = options.conversationId ? { ...callerContext, conversationId: options.conversationId } : callerContext;
      const task = context.agentType !== AGENT_IDS.ORCHESTRATOR;
      const scope = JSON.stringify([context.conversationId, context.agentId, context.agentType, context.ownerGeneration]);
      const review = reviews.resolve(scope, rawArgs);
      if ("error" in review) return review;
      let args = review.args;
      let title = typeof args.title === "string" ? args.title.trim() : "";
      let source = typeof args.source === "string" ? args.source : "";
      const slugArg = typeof args.slug === "string" ? args.slug.trim() : "";
      if (args.kind !== undefined && !isViewKind(args.kind)) return { error: 'kind is "app" or "view".' };
      let kind = isViewKind(args.kind) ? args.kind : undefined;
      let shown: FoundView | null = null;
      let carried = false;
      let moved = "";
      if (args.remove === true) return await removeView(options.remove, context.conversationId ?? "", slugArg);
      if (args.saved !== undefined && args.saved !== false) {
        if (!slugArg) return { error: "slug is required with saved." };
        return await viewSavedValues(options.saved, context.conversationId ?? "", htmlCanvasSlug(slugArg, slugArg), args.saved);
      }
      if (args.read === true) {
        if (!slugArg) return { error: "slug is required with read." };
        const slug = htmlCanvasSlug(slugArg, slugArg);
        const at = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
        const flat = path.join(stellaDataDir, "outputs", "views", `${slug}.view.tsx`);
        const found = (await findView(at, context.conversationId ?? "", slug, options.lookup)) ?? (at === flat ? null : await findView(flat, "", slug, undefined));
        if (!found) return { error: `This chat has no view with slug "${slug}".` };
        return { result: viewSourceReadout({ slug, title: found.title || slug, source: found.source, hasData: found.data !== undefined }), details: { slug, read: true } };
      }
      const editsArg = args.edits ?? args.patch;
      let edited: ReturnType<typeof applyViewEdits> | null = null;
      const suppliedData = args.data;
      if (editsArg !== undefined) {
        if (source.trim()) return { error: "Give either source (the whole file) or edits, not both." };
        if (!slugArg) return { error: "slug is required with edits: it names the view to change." };
        const slug = htmlCanvasSlug(slugArg, title || slugArg);
        const at = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
        const flat = path.join(stellaDataDir, "outputs", "views", `${slug}.view.tsx`);
        const current = (await findView(at, context.conversationId ?? "", slug, options.lookup)) ?? (at === flat ? null : await findView(flat, "", slug, undefined));
        if (!current) return { error: `This chat has no view with slug "${slug}" to edit. Write it with title and source first.` };
        let patched: ReturnType<typeof applyViewEdits>;
        try {
          patched = applyViewEdits(current.source, viewEditsOf(editsArg), !!options.publishViewFiles);
        } catch (error) {
          if (error instanceof ViewEditError) return { error: `View "${current.title || slug}" wasn't changed: ${error.message}` };
          throw error;
        }
        edited = patched;
        title ||= current.title || slug;
        source = patched.source;
        const here = await fs.access(at).then(() => true, () => false);
        const { edits: _edits, patch: _patch, ...rest } = args;
        args = {
          ...rest,
          slug,
          title,
          source,
          ...(args.data === undefined && !here && current.data !== undefined ? { data: current.data } : {}),
        };
      }
      if (!source.trim() && slugArg && args.data !== undefined) return await updateViewData(options, slugArg, args.data, context);
      if (!source.trim()) {
        if (task || !slugArg) return { error: "source is required." };
        const slug = htmlCanvasSlug(slugArg, title || slugArg);
        const at = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
        const flat = path.join(stellaDataDir, "outputs", "views", `${slug}.view.tsx`);
        const [foundAt, byHand] = await Promise.all([
          findView(at, context.conversationId, slug, options.lookup),
          at === flat ? Promise.resolve(null) : findView(flat, "", slug, undefined),
        ]);
        shown = foundAt ?? byHand;
        if (!shown) return { error: `This chat has no view with slug "${slug}". Give the slug a task reported, or write the view with title and source.` };
        title ||= shown.title || slug;
        source = shown.source;
        const handHelper = byHand?.source === source && options.rendersHere ? await readViewHelper(flat) : null;
        const helper = handHelper && handHelper.source !== (await readViewHelper(at))?.source ? handHelper : null;
        args = { slug, title, source, ...(shown.data !== undefined ? { data: shown.data } : {}), ...(helper ? { helper } : {}) };
        if (kind && options.setKind && context.conversationId) {
          moved = await options
            .setKind(context.conversationId, slug, kind)
            .then(() => ` It is in the user's ${kind === "app" ? "Apps" : "Views"} now.`)
            .catch((error: unknown) => ` It couldn't be moved to ${kind === "app" ? "Apps" : "Views"} (${error instanceof Error ? error.message : String(error)}).`);
        }
        if (helper) {
          carried = true;
          kind ??= "app";
        }
      }
      if (!title) return { error: "title is required." };
      if (!source.trim()) return { error: "source is required." };

      const slug = htmlCanvasSlug(slugArg, title);
      const filePath = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
      const restored = shown || edited ? null : await restoredSinceLastCall(stellaDataDir, filePath, source, context);
      if (restored) return restored;

      // Never discover files on show-by-slug, or from indexed source/data
      // that an edit did not supply. Keep the actual author text for review edits.
      const originalArgs = args;
      const originalSource = source;
      const linkFiles = !shown && options.publishViewFiles;
      let linking = false;
      if (linkFiles) {
        const preview = await linkViewFiles(source, suppliedData, context, linkFiles, edited?.authored, true);
        if ("error" in preview) return preview;
        if (preview.changed) {
          linking = true;
          source = preview.source;
          args = { ...args, source, ...(suppliedData !== undefined ? { data: preview.data } : {}) };
        }
      }
      const html = isHtmlViewSource(source);
      const [{ compileView, lintView, isRuneViewSource }, { iconProblems }, { viewTypeProblems, viewPropsNotice }] = await Promise.all([
        import("@stella/views/compile"),
        import("@stella/views/icons"),
        import("@stella/views/typecheck"),
      ]);
      const problems = html ? htmlViewProblems(source) : [...lintView(source), ...iconProblems(source)].map((p) => withLine(`line ${p.line ?? "?"}: ${p.message}`, p.line, source));
      const compiled = html ? null : compileView(source, `${slug}.view.tsx`);
      if (compiled && !compiled.ok) problems.unshift(withLine(`line ${compiled.error.line ?? "?"}${compiled.error.column ? `:${compiled.error.column}` : ""}: ${compiled.error.message}`, compiled.error.line, source));
      const misused = html ? [] : (await viewTypeProblems(source)).map((p) => withLine(`line ${p.line}: ${p.message}`, p.line, source));
      if (problems.length > 0) return { error: brokenView(title, [...problems, ...misused], edited ? "with these edits it has problems" : "it has problems", edited !== null) };

      // Review only a genuinely new Rune file. Never publish the first pass to
      // disk, Drive, history, an open tab or chat. Edits and HTML keep their paths.
      const rune = isRuneViewSource(source);
      let warning = "";
      let unavailable: ViewShotOutcome | null = null;
      if ((rune || review.id) && !shown && !edited) {
        const existing = !review.id && await findView(filePath, context.conversationId ?? "", slug, options.lookup);
        if (!existing) {
          const draft = { title, ...(args.data !== undefined ? { data: args.data } : {}) };
          const picture = review.id && !review.recheck ? null
            : options.rendersHere && (await liveViewHost(stellaDataDir))
              ? await shootViewHere(stellaDataDir, filePath, source, kind, draft)
              : await options.shoot?.({ slug, source, ...draft }).catch(() => null) ?? { missing: "no renderer is connected" };
          if (review.id && await findView(filePath, context.conversationId ?? "", slug, options.lookup)) return { error: reviewConflict };
          const checked = reviews.check(scope, slug, originalArgs, review.id, picture);
          if (checked.error) return { error: checked.error, details: { viewReview: true } };
          if (checked.note) {
            const image = picture && "shot" in picture
              ? viewShotImage(picture.shot, picture.path ?? (await keepViewShot(stellaDataDir, filePath, picture.shot))) : null;
            return withViewShot({ result: checked.note + viewPropsNotice(misused), details: { viewReview: true } }, image);
          }
          if (picture && "missing" in picture) unavailable = picture;
          warning = checked.warning ?? "";
        }
      }
      let helper: ViewHelperArgs | null = null;
      let helperAnswered: number | null = null;
      if (args.helper !== undefined && args.helper !== null) {
        const parsed = viewHelperOf(args.helper);
        if ("error" in parsed) return { error: `View "${title}" wasn't saved: ${parsed.error}` };
        if (!options.rendersHere) return { error: `View "${title}" wasn't saved: a helper runs only in a desktop App, made by a task on the user's computer.` };
        if (kind !== "app" && !(await viewHelperExists(filePath))) return { error: `View "${title}" wasn't saved: a helper belongs to a desktop App, so give kind "app" with it.` };
        const broken = carried ? null : await checkViewHelper(parsed);
        if (broken) return { error: `View "${title}" wasn't saved: ${broken.setup ? "" : "its helper has problems.\n"}${broken.message}` };
        if (!carried) {
          const tried = await tryViewHelper(filePath, parsed, stellaDataDir);
          if (!tried.ok) return { error: `View "${title}" wasn't saved: its helper didn't start. ${tried.message}\nFix the helper and call view again; nothing was saved.` };
          helperAnswered = tried.ms;
        }
        helper = parsed;
      }

      if (linking && linkFiles) {
        const saved = await linkViewFiles(originalSource, suppliedData, context, linkFiles, edited?.authored);
        if ("error" in saved) return saved;
        source = saved.source;
        args = { ...args, source, ...(suppliedData !== undefined ? { data: saved.data } : {}) };
      }
      if (review.id && !reviews.finish(review.id)) return { error: reviewConflict };
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const helperBefore = helper ? await writeViewHelper(filePath, helper, stellaDataDir) : null;
      const dataPath = viewDataPath(filePath);
      const [beforeSource, beforeData] = await Promise.all([
        fs.readFile(filePath, "utf8").catch(() => null),
        fs.readFile(dataPath, "utf8").catch(() => null),
      ]);
      const before = { source: beforeSource, data: beforeData };
      const writtenData = args.data !== undefined ? JSON.stringify(args.data, null, 2) : null;
      if (writtenData !== null) await writeWhole(dataPath, writtenData);
      const rollBack = async (): Promise<string> => {
        if ((await fs.readFile(filePath, "utf8").catch(() => null)) !== source) return "\nA newer version of the view was saved meanwhile, so it stays as it is.";
        if (writtenData !== null && (await fs.readFile(dataPath, "utf8").catch(() => null)) === writtenData) await putBack(dataPath, before.data);
        await putBack(filePath, before.source);
        await helperBefore?.putBack();
        return "";
      };
      await writeWhole(filePath, source);

      const host = options.rendersHere && (await liveViewHost(stellaDataDir));
      const run = options.rendersHere ? await awaitViewStatus(filePath, source, host ? FIRST_RENDER_WAIT_MS : (options.statusWaitMs ?? 1500), { appear: host }) : null;
      if (run?.problem && !warning) {
        const kept = await rollBack();
        return { error: brokenView(title, [withLine(`${run.problem.phase}: ${run.problem.message}`, run.problem.line, source), ...misused], edited ? "with these edits it failed when it ran" : "it failed when it ran", edited !== null) + kept };
      }
      let pictured: ViewShotOutcome | null = null;
      if (rune || review.id) pictured = unavailable;
      else if (shown) pictured = null;
      else if (host && run) pictured = await shootViewHere(stellaDataDir, filePath, source, kind);
      else if (!options.rendersHere && options.shoot) {
        pictured = await options
          .shoot({ slug, title, source, ...(args.data !== undefined ? { data: args.data } : {}) })
          .catch((error: unknown) => ({ missing: `the cloud couldn't draw it (${error instanceof Error ? error.message : String(error)})` }));
      }
      const shot = pictured && "shot" in pictured ? pictured.shot : null;
      const image = pictured && "shot" in pictured ? viewShotImage(pictured.shot, pictured.path ?? (await keepViewShot(stellaDataDir, filePath, pictured.shot))) : null;
      if (shot?.problem) {
        const kept = await rollBack();
        return withViewShot(
          { error: `${brokenView(title, [withLine(`${shot.problem.phase}: ${shot.problem.message}`, shot.problem.line, source), ...misused], edited ? "with these edits it showed an error when it drew" : "it showed an error when it drew", edited !== null)}\nThe picture attached is what the user would have seen.${kept}` },
          image,
        );
      }
      let notRendered: string | null = null;
      if (host && !run) {
        const last = await readViewStatus(filePath);
        const ours = last?.source === viewSourceHash(source);
        notRendered =
          ours && last?.status === "loading" && last.waiting
            ? last.waiting
            : ours && last?.status === "loading"
              ? `it was still starting after ${FIRST_RENDER_WAIT_MS / 1000} s (long work before its first render? move it into an effect)`
              : `Stella didn't pick the file up within ${FIRST_RENDER_WAIT_MS / 1000} s`;
      }

      const createdAt = shown?.createdAt ?? Date.now();
      const published =
        task && options.publish
          ? await options.publish({ filePath, slug, title, source, ...(args.data !== undefined ? { data: args.data } : {}), createdAt, ...(kind ? { kind } : {}) }, context)
              .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
          : null;
      if (!task && !shown && options.index) {
        void options.index({ filePath, slug, title, source, ...(args.data !== undefined ? { data: args.data } : {}), createdAt, ...(kind ? { kind } : {}) }, context).catch((error: unknown) => {
          console.error(`[views] couldn't add "${title}" to Apps: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      const where = `${filePath}${args.data !== undefined ? ` (data in ${slug}.data.json)` : ""}`;
      const chat = !task
        ? ""
        : published && "posted" in published && published.posted
          ? " It is kept for the user on every device but isn't in their chat."
          : published && "error" in published
            ? ` It couldn't reach the user's other devices (${published.error}).`
            : " It isn't in the user's chat.";
      const link = task ? ` Name it in your report by its slug "${slug}"; Stella shows it in the chat when it helps.` : "";
      const ms = Math.round(run?.renderMs ?? 0);
      const result =
        (notRendered
          ? `View "${title}" saved at ${where}, but it hasn't rendered: ${notRendered}.${chat}${link}`
          : run
            ? run.shown === false
              ? task
                ? `View "${title}" rendered (first screen in ${ms} ms); saved at ${where}.${chat}${link}`
                : `View "${title}" rendered (first screen in ${ms} ms) and shows as a card under your reply; saved at ${where}.`
              : `View "${title}" is on screen (rendered in ${ms} ms); saved at ${where}.${chat}${link}`
            : options.rendersHere
              ? `View "${title}" saved at ${where}; it shows when the chat displays it.${chat}${link}`
              : `View "${title}" compiled cleanly; saved at ${where}. Nothing draws it here, so a runtime error shows only on the user's devices.${chat}${link}`) +
        moved +
        (helper
          ? ` Its helper (${helperBefore?.name})${helperAnswered !== null ? ` started and answered on 127.0.0.1 in ${(helperAnswered / 1000).toFixed(1)} s, then stopped; it` : ""} runs while the App is open; \`await stella.helper()\` gives its URL.`
          : "") +
        (edited && !linking ? viewEditsSummary(edited) : "") +
        (linking ? " Local files were linked. Use read:true for the saved source before editing it." : "") +
        viewPropsNotice(misused) +
        viewShotText(pictured) + (warning ? `\n${warning}` : "");
      return withViewShot({
        result,
        details: {
          filePath,
          slug,
          title,
          createdAt,
          ...(kind ? { kind } : {}),
          bytes: Buffer.byteLength(source, "utf8"),
          ...(run?.renderMs != null ? { renderMs: run.renderMs } : {}),
          ...(run ? { rendered: true } : {}),
          ...(warning ? { viewWarning: warning } : {}),
          ...(linking || shown || edited || review.id ? { [SHOWN_ARGS_KEY]: args } : {}),
          ...(shot ? { shot: { width: shot.pixelWidth, height: shot.pixelHeight, contentHeight: shot.contentHeight } } : {}),
        },
      }, image);
    },
  };
};
