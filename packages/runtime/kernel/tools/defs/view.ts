import path from "node:path";
import fs from "node:fs/promises";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { BackendClient } from "@stella/contracts/backend/client";
import { ViewEditError, applyViewEdits, viewEditsOf, viewEditsSummary, viewSourceReadout } from "@stella/views/edits";
import { awaitViewStatus, liveViewHost, readViewRestoreMark, readViewStatus, tellViewRestore, viewDataPath, viewFilePathFor, viewSourceHash } from "@stella/views/files";
import { isViewKind, viewIndexId, type IndexedViewSource, type ViewIndexSetDataResult, type ViewKind } from "@stella/contracts/backend/view-index";
import { SHOWN_ARGS_KEY } from "@stella/contracts/code-nested-tools";
import type { ToolContext, ToolDefinition } from "../types.js";
import { htmlCanvasSlug } from "./html-def.js";
import { checkViewHelper, readViewHelper, tryViewHelper, viewHelperExists, viewHelperOf, writeViewHelper, type ViewHelperArgs } from "./view-helper.js";
import { VIEW_TOOL_DESCRIPTION, VIEW_TOOL_NAME, VIEW_TOOL_PARAMETERS } from "./view-def.js";
import { keepViewShot, shootViewHere, viewShotImage, viewShotText, withViewShot, type ViewShotOutcome } from "./view-shot.js";

/** One version of a task's view, for the user's chat (`@stella/contracts/view-card`). */
export type PublishedView = {
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  /** Apps or Views, when the caller gave one (`ViewIndexRecordArgs.kind`). */
  kind?: ViewKind;
};

/** Saves a version of a task's view in the user's conversation (out of sight: Stella shows it if she chooses); resolves to an error message when it couldn't. */
export type ViewPublisher = (view: PublishedView, context: ToolContext) => Promise<{ posted: boolean } | { error: string }>;

/** Records a version of one of Stella's own views in the account's view index (the Apps list). */
export type ViewIndexer = (view: PublishedView, context: ToolContext) => Promise<void>;

/** Moves a view between Apps and Views in the account's view index, at the user's request. */
export type ViewKindSetter = (conversationId: string, slug: string, kind: ViewKind) => Promise<void>;

/** The newest version of a view in the account's view index (wherever it was made), or null. */
export type ViewLookup = (conversationId: string, slug: string) => Promise<IndexedViewSource | null>;

/** A picture of a view drawn somewhere else (a cloud task: its turn broker's cloud browser); null when nothing can draw it. */
export type ViewShooter = (view: { slug: string; title: string; source: string; data?: unknown }) => Promise<ViewShotOutcome | null>;

/** Replaces a view's live data in the account's view index (every device showing it swaps to it); rejects when it can't. */
export type ViewDataSetter = (args: { conversationId: string; slug: string; data: unknown; createdAt: number }) => Promise<ViewIndexSetDataResult>;

export type ViewToolOptions = {
  stellaDataDir: string;
  /** Whether this host draws views itself (the Rune desktop); the cloud doesn't. */
  rendersHere: boolean;
  /** How a task's view reaches the user's conversation and Apps (Stella's own views ride in her tool calls). */
  publish?: ViewPublisher;
  /** How Stella's own views reach the Apps list (a task's go there with its view card). */
  index?: ViewIndexer;
  /** Where Stella finds a view made elsewhere (a task on another computer or in the cloud) to show it. */
  lookup?: ViewLookup;
  /** How Stella moves a view she shows by its slug to Apps or Views. */
  setKind?: ViewKindSetter;
  /** How new data alone (`view({ slug, data })`) reaches every device showing the view. */
  setData?: ViewDataSetter;
  /** How long to wait for an open view to run the new source. */
  statusWaitMs?: number;
  /** The chat this host's views belong to, when it isn't the caller's own (a cloud task runs as its own thread). */
  conversationId?: string;
  /**
   * Where a host that doesn't draw views gets a picture of one (a cloud task: its turn broker draws it
   * in the cloud browser); null when it can't. A host that draws views takes its own.
   */
  shoot?: ViewShooter;
};

/** How long a new view may take to start and draw its first screen before the tool says it didn't. */
const FIRST_RENDER_WAIT_MS = 3_000;

/** A problem, with the source line it points at. */
const withLine = (text: string, line: number | undefined, source: string): string => {
  if (!line) return text;
  const code = source.split("\n")[line - 1]?.trim();
  return code ? `${text}\n    ${line} | ${code.length > 160 ? `${code.slice(0, 160)}…` : code}` : text;
};

export { hostRendersViews } from "../views-env.js";

/** The error a broken view fails the call with: what's wrong, line by line, and what to do. */
const brokenView = (title: string, problems: string[], why: string, edits = false): string =>
  `View "${title}" wasn't saved: ${why}.\n${problems.join("\n")}\n` +
  (edits
    ? "None of the edits were applied; the view is as it was. Fix them and call view again (the line numbers are of the source with the edits)."
    : "Fix the source and call view again with the whole file; an open view keeps its last good version until then.");

const writeWhole = async (file: string, text: string) => {
  await fs.writeFile(`${file}.tmp`, text, "utf8");
  await fs.rename(`${file}.tmp`, file);
};

/** Puts a file back as it was before this call: its old text, or no file when there was none. */
const putBack = async (file: string, text: string | null) => {
  if (text === null) await fs.rm(file, { force: true });
  else await writeWhole(file, text);
};

/** A desktop task's views go into the conversation (and Apps) through the user's Stella Cloud session. */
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

/**
 * The user restored an earlier version of this view after the caller last saw it, so the caller's
 * whole-file source would undo the restore: say so once, with the file as it is now, and save
 * nothing. (The orchestrator usually learns of a restore from its conversation already; this
 * covers a restore it hasn't read yet, and tasks.)
 */
async function restoredSinceLastCall(dataDir: string, filePath: string, source: string, context: ToolContext) {
  const mark = await readViewRestoreMark(dataDir, filePath);
  if (!mark) return null;
  const who = context.agentType === AGENT_IDS.ORCHESTRATOR ? "orchestrator" : (context.agentId ?? context.agentType ?? "task");
  if (mark.told.includes(who)) return null;
  const current = await fs.readFile(filePath, "utf8").catch(() => null);
  if (current === null || viewSourceHash(current) !== mark.source || viewSourceHash(source) === mark.source) return null;
  await tellViewRestore(dataDir, filePath, mark.createdAt, who);
  // An error, so no device takes this call's source as a new version of the view.
  return {
    error: `Not saved: the user restored this view to its version from ${utcClock(mark.restoredFrom)} (at ${utcClock(mark.createdAt)}), after the version your source is based on, so saving it would undo their restore. The file now holds the restored version:\n\n\`\`\`tsx\n${current}\n\`\`\`\n\nTo change the view, call view again with the whole file built on that source.`,
  };
}

/** Stella's own views on this computer reach the account's Apps list through the user's Stella Cloud session. */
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

/** Stella moves a view she shows by its slug through the user's Stella Cloud session. */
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

/**
 * A server from before kinds refuses a version that names one: the version still lands there,
 * without it, in the one list that server has.
 */
async function withoutKindOnOldServers<T>(view: PublishedView, send: (view: PublishedView) => Promise<T>): Promise<T> {
  try {
    return await send(view);
  } catch (error) {
    if (view.kind === undefined || !/\bkind is not allowed\b/u.test(error instanceof Error ? error.message : String(error))) throw error;
    const { kind: _kind, ...rest } = view;
    return await send(rest);
  }
}

/** New data for a view, into the account's view index through the user's Stella Cloud session. */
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

/** Views made on another computer or in the cloud, from the account's view index through the user's Stella Cloud session. */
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

/**
 * The newest version of a view Stella shows by its slug: the account's index has whichever device
 * or task wrote it last; this computer's file stands in when the index can't be reached or the file
 * is newer (a task here that couldn't reach Stella Cloud).
 */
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
  return local ? { title: "", ...local } : null;
}

const MAX_DATA_BYTES = 1024 * 1024;

/**
 * `view({ slug, data })` with no source: new data for a view that exists, with its code and saved
 * state as they are. This computer's `<slug>.data.json` takes it (an open view here swaps to it at
 * once), and the account's view index takes it as the view's live data, which every other device
 * showing it (the web, the phone, other computers, a shared link) watches.
 */
async function updateViewData(options: ViewToolOptions, slugArg: string, data: unknown, context: ToolContext) {
  const task = context.agentType !== AGENT_IDS.ORCHESTRATOR;
  const slug = htmlCanvasSlug(slugArg, slugArg);
  const text = JSON.stringify(data, null, 2);
  if (text === undefined) return { error: "data must be JSON." };
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_DATA_BYTES) return { error: `The data is ${bytes} bytes; keep it under ${MAX_DATA_BYTES}.` };
  const { stellaDataDir } = options;
  const at = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
  const flat = path.join(stellaDataDir, "outputs", "views", `${slug}.view.tsx`);
  const exists = async (file: string) => fs.access(file).then(() => true, () => false);
  const local = (await exists(at)) ? at : at !== flat && (await exists(flat)) ? flat : null;
  const createdAt = Date.now();
  // The account's copy first: it is what every other device shows, and it knows whether this chat has the view.
  let cloud: ViewIndexSetDataResult | null = null;
  let cloudError: string | null = null;
  // (The cloud sandbox's setter knows its chat from the turn; a computer's names it.)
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
  return { result, details: { filePath, slug, title, createdAt: cloud?.dataAt ?? createdAt, dataOnly: true } };
}

export const createViewTool = (options: ViewToolOptions): ToolDefinition => {
  const { stellaDataDir } = options;
  return {
    name: VIEW_TOOL_NAME,
    replay: "unsafe",
    agentTypes: [AGENT_IDS.ORCHESTRATOR, AGENT_IDS.GENERAL],
    description: VIEW_TOOL_DESCRIPTION,
    parameters: VIEW_TOOL_PARAMETERS,
    execute: async (rawArgs, callerContext) => {
      const context = options.conversationId ? { ...callerContext, conversationId: options.conversationId } : callerContext;
      const task = context.agentType !== AGENT_IDS.ORCHESTRATOR;
      let args = rawArgs;
      let title = typeof args.title === "string" ? args.title.trim() : "";
      let source = typeof args.source === "string" ? args.source : "";
      const slugArg = typeof args.slug === "string" ? args.slug.trim() : "";
      if (args.kind !== undefined && !isViewKind(args.kind)) return { error: 'kind is "app" or "view".' };
      let kind = isViewKind(args.kind) ? args.kind : undefined;
      // Stella shows a view that already exists (a task's, or one of her own) by its slug alone.
      let shown: FoundView | null = null;
      // A helper a task wrote by hand beside its App, brought along when Stella shows it.
      let carried = false;
      let moved = "";
      // The newest source of a view, wherever it was made, to edit it from; nothing changes.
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
      // Surgical edits to a view that exists: its current source with each edit applied, then
      // checked, run and saved as a whole-file write is.
      let edited: { counts: number[]; snippets: string[] } | null = null;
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
          patched = applyViewEdits(current.source, viewEditsOf(editsArg));
        } catch (error) {
          if (error instanceof ViewEditError) return { error: `View "${current.title || slug}" wasn't changed: ${error.message}` };
          throw error;
        }
        edited = { counts: patched.counts, snippets: patched.snippets };
        title ||= current.title || slug;
        source = patched.source;
        // A view this computer hasn't got (made on another device) takes its data along with it.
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
      // New data alone for a view that exists: its code and saved state stay.
      if (!source.trim() && slugArg && args.data !== undefined) return await updateViewData(options, slugArg, args.data, context);
      if (!source.trim()) {
        if (task || !slugArg) return { error: "source is required." };
        const slug = htmlCanvasSlug(slugArg, title || slugArg);
        const at = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
        // A view a task wrote by hand (no `view` tool) sits in the flat views folder.
        const flat = path.join(stellaDataDir, "outputs", "views", `${slug}.view.tsx`);
        const [foundAt, byHand] = await Promise.all([
          findView(at, context.conversationId, slug, options.lookup),
          at === flat ? Promise.resolve(null) : findView(flat, "", slug, undefined),
        ]);
        shown = foundAt ?? byHand;
        if (!shown) return { error: `This chat has no view with slug "${slug}". Give the slug a task reported, or write the view with title and source.` };
        title ||= shown.title || slug;
        source = shown.source;
        // A desktop App written by hand keeps the helper beside it, so it comes along as an App.
        const handHelper = byHand?.source === source && options.rendersHere ? await readViewHelper(flat) : null;
        const helper = handHelper && handHelper.source !== (await readViewHelper(at))?.source ? handHelper : null;
        args = { slug, title, source, ...(shown.data !== undefined ? { data: shown.data } : {}), ...(helper ? { helper } : {}) };
        // Showing it with a kind moves it there for the user.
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
      // Each chat keeps its views in a folder of its own, so the same slug in two chats is two views.
      const filePath = await viewFilePathFor(stellaDataDir, context.conversationId, slug);
      // Edits apply to the file as it is now, a restore included.
      const restored = shown || edited ? null : await restoredSinceLastCall(stellaDataDir, filePath, source, context);
      if (restored) return restored;

      // A view that wouldn't compile or run fails the call (it throws in `code`), so the caller fixes
      // it before it moves on; nothing is saved, and an open view keeps its last good version.
      const [{ compileView, lintView }, { iconProblems }, { viewTypeProblems, viewPropsNotice }] = await Promise.all([
        import("@stella/views/compile"),
        import("@stella/views/icons"),
        import("@stella/views/typecheck"),
      ]);
      const problems = [...lintView(source), ...iconProblems(source)].map((p) => withLine(`line ${p.line ?? "?"}: ${p.message}`, p.line, source));
      const compiled = compileView(source, `${slug}.view.tsx`);
      if (!compiled.ok) problems.unshift(withLine(`line ${compiled.error.line ?? "?"}${compiled.error.column ? `:${compiled.error.column}` : ""}: ${compiled.error.message}`, compiled.error.line, source));
      // Props the kit's types don't allow: a view runs without them, so it is saved, but the caller hears of each.
      const misused = (await viewTypeProblems(source)).map((p) => withLine(`line ${p.line}: ${p.message}`, p.line, source));
      if (problems.length > 0) return { error: brokenView(title, [...problems, ...misused], edited ? "with these edits it has problems" : "it has problems", edited !== null) };

      // A desktop App's local helper goes beside it, checked first, so a broken one saves nothing.
      let helper: ViewHelperArgs | null = null;
      let helperAnswered: number | null = null;
      if (args.helper !== undefined && args.helper !== null) {
        const parsed = viewHelperOf(args.helper);
        if ("error" in parsed) return { error: `View "${title}" wasn't saved: ${parsed.error}` };
        if (!options.rendersHere) return { error: `View "${title}" wasn't saved: a helper runs only in a desktop App, made by a task on the user's computer.` };
        if (kind !== "app" && !(await viewHelperExists(filePath))) return { error: `View "${title}" wasn't saved: a helper belongs to a desktop App, so give kind "app" with it.` };
        // One written by hand is already on disk; the App reports its errors when it runs.
        const broken = carried ? null : await checkViewHelper(parsed);
        if (broken) return { error: `View "${title}" wasn't saved: ${broken.setup ? "" : "its helper has problems.\n"}${broken.message}` };
        // It is started once, as the App will start it, and must answer on its port before anything is saved.
        if (!carried) {
          const tried = await tryViewHelper(filePath, parsed, stellaDataDir);
          if (!tried.ok) return { error: `View "${title}" wasn't saved: its helper didn't start. ${tried.message}\nFix the helper and call view again; nothing was saved.` };
          helperAnswered = tried.ms;
        }
        helper = parsed;
      }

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
      // A version that fails comes out again, so the file stays the last good version every device has;
      // but only what this call wrote and the files still hold: a newer save or a restore since then is
      // the view now, and stays.
      const rollBack = async (): Promise<string> => {
        if ((await fs.readFile(filePath, "utf8").catch(() => null)) !== source) return "\nA newer version of the view was saved meanwhile, so it stays as it is.";
        if (writtenData !== null && (await fs.readFile(dataPath, "utf8").catch(() => null)) === writtenData) await putBack(dataPath, before.data);
        await putBack(filePath, before.source);
        await helperBefore?.putBack();
        return "";
      };
      // Write the source whole in one rename, so an open view never reads half a file.
      await writeWhole(filePath, source);

      // A views host runs each view written here as soon as it lands, so even the first write can
      // say whether it rendered; with no host, only a view already open reports.
      const host = options.rendersHere && (await liveViewHost(stellaDataDir));
      const run = options.rendersHere ? await awaitViewStatus(filePath, source, host ? FIRST_RENDER_WAIT_MS : (options.statusWaitMs ?? 1500), { appear: host }) : null;
      if (run?.problem) {
        const kept = await rollBack();
        return { error: brokenView(title, [withLine(`${run.problem.phase}: ${run.problem.message}`, run.problem.line, source), ...misused], edited ? "with these edits it failed when it ran" : "it failed when it ran", edited !== null) + kept };
      }
      // A picture of the first screen as the user will see it, so the caller sees what it made (and
      // fixes what only shows on screen). What the view shows wrong while it is drawn (an error under
      // it) fails the call as a run failure does, with the picture of it.
      // (A view shown by its slug is already made: no picture.)
      let pictured: ViewShotOutcome | null = null;
      if (shown) pictured = null;
      else if (host && run) pictured = await shootViewHere(stellaDataDir, filePath, source);
      else if (!options.rendersHere && options.shoot) {
        pictured = await options
          .shoot({ slug, title, source, ...(args.data !== undefined ? { data: args.data } : {}) })
          .catch((error: unknown) => ({ missing: `the cloud couldn't draw it (${error instanceof Error ? error.message : String(error)})` }));
      }
      const shot = pictured && "shot" in pictured ? pictured.shot : null;
      // On disk too, so a `code` cell that called view attaches it by path.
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

      // A view shown by its slug keeps its version's time, so every device's history has it once.
      const createdAt = shown?.createdAt ?? Date.now();
      // Stella's own calls reach her other devices as they are, and her reply shows them; a task's
      // calls stay in its thread, so each good version of its view goes into the conversation as a
      // view card that no chat shows by itself: Stella shows it, by its slug, when she chooses.
      const published =
        task && options.publish
          ? await options.publish({ filePath, slug, title, source, ...(args.data !== undefined ? { data: args.data } : {}), createdAt, ...(kind ? { kind } : {}) }, context)
          : null;
      // Stella's own good versions go to the Apps list in the background: the chat doesn't wait on it.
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
        (edited ? viewEditsSummary(edited) : "") +
        viewPropsNotice(misused) +
        viewShotText(pictured);
      // Other devices (the phone, the web chat) run the newest version of each slug from this
      // call's arguments, which sync as written; tool results are redacted on the way to the cloud.
      return withViewShot({
        result,
        details: {
          filePath,
          slug,
          title,
          createdAt,
          bytes: Buffer.byteLength(source, "utf8"),
          ...(run?.renderMs != null ? { renderMs: run.renderMs } : {}),
          ...(run ? { rendered: true } : {}),
          // A view shown by its slug: the chat records the call with the source it showed, so every
          // device runs it from this reply as it runs a view Stella wrote.
          // Edits likewise record the whole new source in place of the edits.
          ...(shown || edited ? { [SHOWN_ARGS_KEY]: args } : {}),
          ...(shot ? { shot: { width: shot.pixelWidth, height: shot.pixelHeight, contentHeight: shot.contentHeight } } : {}),
        },
      }, image);
    },
  };
};
