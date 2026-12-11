import type { RemovedViewResult } from "@stella/contracts/backend/view-index";

export const VIEW_TOOL_NAME = "view";

export const VIEW_TOOL_DESCRIPTION =
  "Save and show a Stella View: a live mini-app or document written as one complete HTML document (HTML, CSS and inline JS, with a 2D <canvas> for charts), which Stella draws natively on desktop and in the WebView on phones and the web. It is how Stella shows anything visual: reports, plans, comparisons, dashboards, trackers, tools, games, explainers and apps the user keeps. A view is kept for the user on every device (an app in Apps, anything else in Views) and can be shared as a link; the page gets window.stella for saved values that sync, the view's data, the theme and calls into Stella. Stella's own views show live as a card under her reply; a task's view stays out of the chat until Stella shows it, by calling view with just its slug. Something that needs a real browser (a website, an npm or web library) is a web project instead.\n\n" +
  "It checks the page and returns whether it was saved, with a picture of its first screen as the user sees it (the side panel, 480 px wide, their theme), on a create or an edit: look at it and fix what's off with edits; never build your own preview or read Stella's source to see a view. When Stella's engine can't draw the page itself, the result says it opens in the slower WebView and why: change what it names. A page with problems isn't saved: the call fails with each one (in code, `await tools.view(...)` throws), and an open view keeps its last good version. To change part of a view, call it with its slug and edits instead of source: each oldString must match the current source exactly, once (or set replaceAll), and the edits apply in order, all or none, then the result is checked as a whole. They apply to the view's newest source wherever it was made (this computer, another device or the cloud). To see that source first (a view you didn't just write, or one made elsewhere), call view with its slug and read: true, which changes nothing. To rewrite it, call it again with the same slug and the whole new document. Either way open copies reload to it with their saved values. To change only its data, call it with slug and data and no source (from Stella, a task, a scheduled task or a watch): every open copy on every device gets the new stella.data live, with its code and saved values unchanged. Views made earlier as TSX still open and take edits to their TSX source; rebuild one as HTML only when the user asks. When the user asks to remove, delete or get rid of a view or App, call view with its slug and remove: true: it leaves Apps and Views on every device for the user's Recently deleted (with its data, saved values and helper), where they can restore it or delete it for good; only the user deletes one for good.\n\n" +
  "How to write the page (window.stella, what the engine draws, design) is in the `stella-views` skill: read ~/.stella/skills/stella-views/SKILL.md before you write a view, unless you already read it in this conversation.";

export const VIEW_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    slug: {
      type: "string",
      description:
        "Kebab-case id and filename (e.g. 'trip-budget'), up to 64 chars. The same slug replaces that view and keeps its stored values; a new one makes a new view.",
    },
    title: {
      type: "string",
      description: "Short title for the view's tab and card (e.g. 'Trip budget').",
    },
    source: {
      type: "string",
      description: "The whole page: one complete HTML document starting with <!doctype html> (a view made earlier as TSX keeps a TSX source). Left out with edits, they change the current one; left out with data, only the view's data changes; left out with no data, Stella shows a view this chat already has (one a task made) in her reply.",
    },
    remove: {
      type: "boolean",
      description:
        "With slug alone: moves that view or App (this chat's, or the user's only one with that slug) out of Apps and Views on every device into the user's Recently deleted, where they can restore it or delete it for good. Use it when the user asks to remove or delete one; it doesn't touch files, folders or media the App worked with.",
    },
    read: {
      type: "boolean",
      description: "With slug alone: returns the view's newest source, wherever it was made, to copy edits from. Changes and shows nothing.",
    },
    edits: {
      type: "array",
      description:
        "Instead of source: exact search-and-replace changes to the view's current source, applied in order. Each oldString is copied from the source with enough lines around it to match once; newString replaces it (\"\" deletes it). Fails, changing nothing, when an oldString isn't found or matches more than once.",
      items: {
        type: "object",
        properties: {
          oldString: { type: "string", description: "Exact text in the current source, whitespace included." },
          newString: { type: "string", description: "What replaces it." },
          replaceAll: { type: "boolean", description: "Replace every match instead of requiring exactly one." },
        },
        required: ["oldString", "newString"],
      },
    },
    data: {
      description:
        "Optional JSON the page reads as stella.data (useData() in a TSX view). With slug and no source, it replaces the data of a view this chat already has, live on every device, without changing its code.",
    },
    kind: {
      type: "string",
      enum: ["view", "app"],
      description:
        "Which list keeps it. 'app' for a tool the user will come back to and use again (a tracker, calculator, planner, game); 'view' (the default) for something read or looked at, however interactive (a report, comparison, benchmark, chart, explainer, one-pager). Left out on an edit, it keeps its kind. The user can move a view between Apps and Views themselves; to move one for them, call view with just its slug and kind.",
    },
    helper: {
      type: "object",
      description:
        "Desktop Apps only (kind 'app'): a local companion script for what a view can't do itself: running programs installed on this computer (ffmpeg, OBS, a CLI) or a long-lived local service. Leave it out for files in a folder the user picks, the microphone and transcription: the page does those itself (stella.pickFolder, stella.record, stella.transcribe). Stella starts it when the App opens and stops it when the App closes, with env PORT (serve HTTP on 127.0.0.1 there), STELLA_HELPER_TOKEN (the App's requests carry it as header X-Stella-Helper-Token) and STELLA_HELPER_DATA (its own folder). In the page, `await stella.helper()` gives its URL for stella.fetch; on the user's other devices (phone, web, another computer) it gives an address whose fetches reach the helper here while this computer is on, so talk to it only with fetch and text or JSON answers (pictures inline as base64), and show the message of a rejected call (it names this computer when it's off). `stella.pickFolder()` and a picked file's `path` give it local paths. Saving starts it once to check it answers HTTP on PORT; one that crashes or doesn't answer saves nothing, and the error has its output.",
      properties: {
        language: { type: "string", enum: ["python", "bun"], description: "python: Python 3 standard library only; bun: TypeScript run by Bun." },
        source: { type: "string", description: "The whole script." },
      },
      required: ["language", "source"],
    },
  },
  required: ["slug"],
};

/** The tool's answer to a removal, shared by every place the view tool runs. */
export const removedViewText = (removed: RemovedViewResult): string => {
  const list = removed.kind === "app" ? "Apps" : "Views";
  const label = `${removed.kind === "app" ? "App" : "View"} "${removed.title}"`;
  if (!removed.removed) return `${label} was already in the user's Recently deleted; nothing changed.`;
  return (
    `${label} is out of the user's ${list} on every device and in their Recently deleted, where they can restore it or delete it for good (only they can).` +
    ` Its data, saved values${removed.helperDeviceId ? " and helper" : ""} go with it; the chat that made it keeps its card, and files, folders and media it worked with weren't touched.`
  );
};

/** Why a removal failed, in the tool's words. */
export const removeViewError = (slug: string, error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  if (/removeView|not allowed|unknown (call|method)|isn't a call/iu.test(message) && !/slug/u.test(message)) {
    return `"${slug}" wasn't removed: the user's Stella account doesn't take removals yet (${message}).`;
  }
  return `"${slug}" wasn't removed: ${message}`;
};
