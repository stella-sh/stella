export const EMAIL_TOOL_NAME = "email";

export const EMAIL_TOOL_ACTIONS = ["inbox", "read", "search", "draft", "send", "archive", "page", "off"] as const;

export const EMAIL_TOOL_DESCRIPTOR = {
  name: EMAIL_TOOL_NAME,
  label: "Email",
  workingText: "Reading email",
  description:
    "The user's Gmail, every account connected through Stella. With Email on you read the mail yourself and keep the user's Email page; see the Email section of your instructions for when.\n" +
    "- inbox: what arrived (and what the user sent) since your last read, by thread with mailing lists folded, then the user's email note and the page as it stands. Reading it marks it read.\n" +
    "- read: a whole thread (`account`, `thread`). search: Gmail search syntax (`query`, optional `account`) over all mail, read or not.\n" +
    "- draft: saves a reply in the thread of `message` as a Gmail draft (`body` plain text, written as the user; `all` to reply to everyone). send: sends it, only when the user said to send this exact reply (a tap on its button, or Send on its email card, counts; a saved approval rule never does), passing `draft` (its draft id) to send that Gmail draft; if the draft was changed in Gmail, nothing is sent and you get its current text. Repeating a send never sends twice.\n" +
    "- archive: `threads` [{account, thread}] out of the inbox; `undo`: true puts them back.\n" +
    "- page: writes the Email page and the note; with nothing given it shows both in full. `items` [{id, section: needs_you|handled|waiting, title, gist, detail?, action?, draft?, draftId?, from?, threads?, urgent?}] adds or updates items by id (fields left out keep their value; null clears one), `remove` [ids] drops them. `action` is the item's one button, 2 to 4 words (\"Send reply\", \"Pay it\", \"Confirm 7:30\"), left out when there is no step. `draft` is the text of the reply you drafted and `draftId` its Gmail draft id. `urgent` (needs_you only) reaches the user's phone the first time it is set. Handled items leave the page after 3 days. `note` replaces the whole note: the user's standing email instructions and what matters to them, one per line, in their words; it also decides which new mail wakes you between reads. Write it from the note as it stands now (`page` with nothing given shows it), since the user removes lines on the Email page.\n" +
    "- off: turns Email off, when the user asks.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: EMAIL_TOOL_ACTIONS },
      account: { type: "string", description: "The Gmail address it is in (needed when several are connected)." },
      thread: { type: "string", description: "read: the thread id." },
      query: { type: "string", description: "search: Gmail search syntax." },
      message: { type: "string", description: "draft/send: the message id being answered." },
      body: { type: "string", description: "draft/send: the reply text, without the quoted original." },
      all: { type: "boolean", description: "draft/send: reply to everyone on it." },
      draft: { type: "string", description: "send: the id of the draft to send." },
      threads: {
        type: "array",
        items: {
          type: "object",
          properties: { account: { type: "string" }, thread: { type: "string" } },
          required: ["account", "thread"],
        },
        description: "archive: the threads.",
      },
      undo: { type: "boolean", description: "archive: put back in the inbox." },
      items: {
        type: "array",
        items: { type: "object", additionalProperties: true, properties: { id: { type: "string" } }, required: ["id"] },
        description: "page: items to add or update.",
      },
      remove: { type: "array", items: { type: "string" }, description: "page: item ids to drop." },
      note: { type: "string", description: "page: the whole new note." },
    },
    required: ["action"],
  },
} as const;