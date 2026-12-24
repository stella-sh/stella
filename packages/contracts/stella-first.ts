import { PI_ASK_FIRST_PREFIX } from "./pi-chat.js";
import type { SavedValuesElsewhere } from "./user-ask.js";

/**
 * Stella-first: a task's card for the user (ask_user, request_secure_input) goes to Stella first, and reaches the
 * user only if she doesn't answer it herself within the wait. Shared by every host a task can run on (desktop and
 * cloud pi through pi-durable, cloud Claude Code through its code bridge), so they screen the same way.
 */
export const ASK_USER_TOOL = "ask_user";
export const REQUEST_SECURE_INPUT_TOOL = "request_secure_input";
export const STELLA_FIRST_TOOLS: readonly string[] = [ASK_USER_TOOL, REQUEST_SECURE_INPUT_TOOL];

/**
 * A card (pay, send as the user, an action they may allow for longer, a takeover) is the user's own yes, which Stella
 * can't give for them, so it skips her and shows at once; a card_result only updates a card already answered.
 */
export const goesStraightToUser = (tool: string, args: Record<string, unknown>): boolean =>
  tool === ASK_USER_TOOL && (args.card !== undefined || args.card_result !== undefined);

export const STELLA_FIRST_WAIT_MS = 90_000;
export const STELLA_FIRST_POLL_MS = 1_000;
export const STELLA_FIRST_PASS_MS = 15 * 60_000;

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object") : [];

const QUESTION_MAX_CHARS = 2_000;
const OPTION_MAX_CHARS = 500;
const SAVED_LIST_MAX = 40;

const describeQuestions = (args: Record<string, unknown>): string =>
  list(args.questions)
    .map((question) => {
      const options = list(question.options)
        .map((option) => {
          const label = text(option.label, OPTION_MAX_CHARS);
          const hint = text(option.hint, OPTION_MAX_CHARS);
          return label ? `  - ${label}${hint ? ` (${hint})` : ""}` : "";
        })
        .filter(Boolean);
      const detail = text(question.detail, QUESTION_MAX_CHARS);
      return [`- ${text(question.question, QUESTION_MAX_CHARS)}`, ...(detail ? [`  ${detail}`] : []), ...options].join("\n");
    })
    .join("\n");

const describeSecureCard = (args: Record<string, unknown>): string => {
  const service = text(args.service, 200);
  const account = text(args.account, 200);
  const preset = text(args.preset, 16);
  const fields = list(args.fields)
    .map((field) => text(field.label, OPTION_MAX_CHARS) || text(field.id, 48))
    .filter(Boolean);
  const asked = [preset === "login" ? "username and password" : preset === "card" ? "payment card" : "", ...fields]
    .filter(Boolean)
    .join(", ");
  const detail = text(args.detail, QUESTION_MAX_CHARS);
  return [
    `a secure card: "${text(args.purpose, QUESTION_MAX_CHARS)}"`,
    service ? ` for ${service}${account ? ` (account ${account})` : ""}` : "",
    asked ? `, asking for ${asked}` : "",
    args.replace_saved === true ? " (the value saved for it did not work)" : "",
    detail ? `. Detail: ${detail}` : "",
  ].join("");
};

const describeSavedHere = (savedHere: readonly Record<string, unknown>[]): string => {
  if (savedHere.length === 0) return "Nothing is saved in Stella on this computer.";
  const lines = savedHere.slice(0, SAVED_LIST_MAX).map((entry) => {
    const account = text(entry.account, 200);
    const fields = Array.isArray(entry.fields) ? entry.fields.map((field) => text(field, 60)).filter(Boolean) : [];
    return `- ${text(entry.service, 200)}${account ? ` (${account})` : ""}${fields.length ? `: ${fields.join(", ")}` : ""}`;
  });
  return `Nothing saved in Stella on this computer matched that service. Saved here (names only):\n${lines.join("\n")}`;
};

const describeElsewhere = (elsewhere: SavedValuesElsewhere): string => {
  const names = elsewhere.devices.join(" / ") || "their other devices";
  const lead = `They have ${elsewhere.count} saved in Stella on ${names} that this computer hasn't been let in to, so it may be one of those.`;
  if (elsewhere.state === "not_let_in" || elsewhere.state === "asked") {
    return `${lead} They are asked to allow this computer first (that gives it all of them), and get the card only if it still isn't found.`;
  }
  const why =
    elsewhere.state === "not_now" ? "They chose not to use them here"
    : elsewhere.state === "declined" ? "Letting this computer in was declined on another device"
    : elsewhere.state === "removed" ? "This computer was taken off their devices"
    : "This computer can't check their list of devices";
  return `${lead} ${why}; Settings > Saved private values changes that.`;
};

/** The note Stella gets before a task's card reaches the user. */
export const stellaFirstNote = (
  tool: string,
  args: Record<string, unknown>,
  savedHere?: readonly Record<string, unknown>[],
  elsewhere?: SavedValuesElsewhere,
): string =>
  [
    tool === ASK_USER_TOOL
      ? `${PI_ASK_FIRST_PREFIX} I'd ask them:\n${describeQuestions(args)}`
      : `${PI_ASK_FIRST_PREFIX} I'd show them ${describeSecureCard(args)}.`,
    ...(savedHere ? [describeSavedHere(savedHere)] : []),
    ...(elsewhere ? [describeElsewhere(elsewhere)] : []),
    `It goes to them in ${STELLA_FIRST_WAIT_MS / 1000} seconds unless you reply.`,
  ].join("\n\n");

/** What the task gets instead of the card when Stella answered it herself. */
export const stellaFirstRepliedText = (tool: string, reply: string): string =>
  `Stella saw this before it reached the user, and answered instead:\n\n${reply}\n\nAct on her answer. If she says only the user can give this, call ${tool} again and it goes straight to them.`;

/**
 * What the task gets when Stella could not be told about its card: the card is not shown (it never reaches the
 * user unscreened), and the task takes the question to its starter instead.
 */
export const stellaFirstUnreachableText = (tool: string): string =>
  `This card was not shown: every card goes to Stella first, and she couldn't be reached from here just now. Put the question in a send_message to whoever started you (without done) and carry on with what doesn't depend on it; they ask the user if it's needed. If it can't wait, try ${tool} again in a minute.`;

export const FROM_STELLA_MESSAGE = '<agent-message from="Stella"';