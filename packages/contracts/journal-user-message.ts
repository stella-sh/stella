import { readViewAction, type ViewAction } from "./backend/views.js";
import { ATTACHED_FILES_ONLY_PROMPT, splitAttachmentPreamble } from "./chat-attachments.js";
import { messageText } from "./conversation-protocol.js";
import { LONG_TYPED_TEXT_PROMPT, PASTED_TEXT_ONLY_PROMPT, QUOTED_TEXT_ONLY_PROMPT } from "./pasted-text.js";
import { TURN_PROMPT_MAX_CHARS } from "./turn-plane/turn-start.js";

export type JournalPastedText = { lines: number; chars: number; text?: string };

export type JournalUserDisplayContext = {
  pastedTexts?: JournalPastedText[];
  appSelectionLabels?: string[];
  appSelectionLabel?: string;
  activityLabel?: string;
  viewAction?: ViewAction;
  quotedText?: string;
};

export type JournalDeclaredFile = {
  name?: string;
  path?: string;
  mimeType?: string;
  size?: number;
};

export type JournalUserMessage = {
  text: string;
  displayText?: string;
  drivePaths: string[];
  inlineImages: { data: string; mimeType: string }[];
  declaredFiles: JournalDeclaredFile[];
  displayContext?: JournalUserDisplayContext;
  blank: boolean;
};

const MAX_PATH_CHARS = 400;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const blocksOf = (payload: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(payload.content)
    ? payload.content.flatMap((entry) => {
        const block = asRecord(entry);
        return block ? [block] : [];
      })
    : [];

const turnAttachmentPaths = (payload: Record<string, unknown>): string[] => {
  const raw = asRecord(payload.providerContext)?.attachments;
  return Array.isArray(raw)
    ? raw.filter(
        (path): path is string =>
          typeof path === "string" && path.length > 0 && path.length <= MAX_PATH_CHARS,
      )
    : [];
};

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** The user's own long text, whole, when it was sent as the message's last paste. */
const typedTextOf = (payload: Record<string, unknown>, prompt: string): string | undefined => {
  if (prompt !== LONG_TYPED_TEXT_PROMPT) return undefined;
  const pasted = asRecord(payload.metadata)?.pastedTexts;
  return Array.isArray(pasted) ? nonEmpty(pasted.at(-1)) : undefined;
};

const displayContextOf = (
  payload: Record<string, unknown>,
  typed?: string,
): JournalUserDisplayContext | undefined => {
  const context = asRecord(asRecord(payload.metadata)?.context);
  if (!context) return undefined;
  const pastedTexts = (Array.isArray(context.pastedTexts) ? context.pastedTexts : [])
    .flatMap((entry): JournalPastedText[] => {
      const descriptor = asRecord(entry);
      return descriptor &&
        typeof descriptor.lines === "number" &&
        typeof descriptor.chars === "number"
        ? [{
            lines: descriptor.lines,
            chars: descriptor.chars,
            ...(typeof descriptor.text === "string" ? { text: descriptor.text } : {}),
          }]
        : [];
    });
  const own = typed ? pastedTexts.pop() : undefined;
  if (own && typed && typed.length > TURN_PROMPT_MAX_CHARS) pastedTexts.push({ ...own, text: typed });
  const appSelectionLabels = Array.isArray(context.appSelectionLabels)
    ? context.appSelectionLabels.filter((label): label is string => Boolean(nonEmpty(label)))
    : [];
  const appSelectionLabel = nonEmpty(context.appSelectionLabel);
  const activityLabel = nonEmpty(context.activityLabel);
  const quotedText = nonEmpty(context.quotedText);
  const viewAction = readViewAction(context);
  const result: JournalUserDisplayContext = {
    ...(viewAction ? { viewAction } : {}),
    ...(pastedTexts.length ? { pastedTexts } : {}),
    ...(appSelectionLabels.length ? { appSelectionLabels } : {}),
    ...(appSelectionLabel ? { appSelectionLabel } : {}),
    ...(activityLabel ? { activityLabel } : {}),
    ...(quotedText ? { quotedText } : {}),
  };
  return Object.keys(result).length ? result : undefined;
};

const declaredFilesOf = (payload: Record<string, unknown>): JournalDeclaredFile[] =>
  (Array.isArray(payload.attachments) ? payload.attachments : []).flatMap(
    (entry): JournalDeclaredFile[] => {
      const record = asRecord(entry);
      if (record?.kind !== "file") return [];
      const path =
        typeof record.path === "string"
          ? record.path
          : typeof record.sourcePath === "string"
            ? record.sourcePath
            : undefined;
      return [{
        ...(typeof record.name === "string" ? { name: record.name } : {}),
        ...(path ? { path } : {}),
        ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
        ...(typeof record.size === "number" ? { size: record.size } : {}),
      }];
    },
  );

export const journalUserMessage = (
  payload: Record<string, unknown>,
): JournalUserMessage => {
  const prompt = splitAttachmentPreamble(messageText(payload));
  const storedDisplayText = asRecord(payload.metadata)?.displayText;
  const displayText = typeof storedDisplayText === "string" ? storedDisplayText : undefined;
  const typed = typedTextOf(payload, prompt.text);
  const displayContext = displayContextOf(payload, typed);
  const drivePaths = [...new Set([...turnAttachmentPaths(payload), ...prompt.paths])];
  const blocks = blocksOf(payload);
  const inlineImages = blocks.flatMap((block) =>
    block.type === "image" &&
    typeof block.data === "string" &&
    block.data.length > 0 &&
    typeof block.mimeType === "string"
      ? [{ data: block.data, mimeType: block.mimeType }]
      : [],
  );
  const declaredFiles = declaredFilesOf(payload);
  const attachmentsOnly =
    asRecord(asRecord(payload.metadata)?.context)?.attachmentsOnly === true &&
    prompt.text.trim() === ATTACHED_FILES_ONLY_PROMPT;
  const text =
    displayText ??
    (typed && typed.length <= TURN_PROMPT_MAX_CHARS ? typed : undefined) ??
    (((prompt.text === PASTED_TEXT_ONLY_PROMPT || prompt.text === LONG_TYPED_TEXT_PROMPT) && displayContext?.pastedTexts?.length) ||
    (prompt.text === QUOTED_TEXT_ONLY_PROMPT && displayContext?.quotedText) ||
    attachmentsOnly
      ? ""
      : prompt.text);
  return {
    text,
    ...(displayText !== undefined ? { displayText } : {}),
    drivePaths,
    inlineImages,
    declaredFiles,
    ...(displayContext ? { displayContext } : {}),
    blank:
      !text.trim() &&
      drivePaths.length === 0 &&
      declaredFiles.length === 0 &&
      !displayContext &&
      !blocks.some((block) => block.type !== "text"),
  };
};
