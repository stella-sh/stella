import type { RemovedViewResult } from "@stella/contracts/backend/view-index";

export const VIEW_TOOL_NAME = "view";

export const VIEW_TOOL_DESCRIPTION =
  "Save and show a Stella View or App. Read ~/.stella/skills/stella-views/SKILL.md first. New work is Rune: @rune/ui for UI, @rune/game for games, 3D and real-time canvas (see GAME.md). Keep existing Rune, HTML and kit TSX files in their own format. Reports, comparisons and explainers go in Views; reusable tools, trackers and games in Apps. Both sync across devices and can be shared. Websites are separate web projects.\n\n" +
  "If a new Rune file returns a private picture before saving, inspect it once and immediately finish in your next call with slug, review (the returned id) and any needed edits. Omit edits if it looks right. Do this silently; never build a separate preview. If a fix fails, retry with the new id. Disclose any unresolved issue on save. Stella's saved View appears as a card; a task gives Stella the slug to show it.\n\n" +
  "Use read with slug for the latest source. Send edits for small changes or source for a rewrite. Open copies reload with saved values intact. With slug and data alone, update live data everywhere. With slug alone, show a saved View. With remove, move it to Recently deleted on request.";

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
      description: "One Rune file starting // @stella/rune 1. For games and 3D put // @rune/game on line two and export play. Preserve the format when editing.",
    },
    review: {
      type: "string",
      description: "Finish a private Rune preview with its returned id and slug. Include edits if needed.",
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
        "Optional JSON the page reads as stella.data (useData() in an older kit view). With slug and no source, it replaces the data of a view this chat already has, live on every device, without changing its code.",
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
