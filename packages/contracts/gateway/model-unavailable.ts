export const MODEL_UNAVAILABLE_CODE = "model_unavailable" as const;

export const MODEL_UNAVAILABLE_STATUS = 503;

export const STELLA_COULDNT_ANSWER_MESSAGE = "Stella couldn't answer just now. Try again.";

/** A session start that kept getting 502/503/504 or timing out for its whole wait: a short outage on our side. */
export const STELLA_SESSION_UNAVAILABLE_MESSAGE = "Stella is having trouble connecting. Try again in a moment.";

/** Said as it is, without the "Stella couldn't answer:" prefix or the provider wording around it. */
export const sessionUnavailableNotice = (text: string | null | undefined): string | null =>
  text?.includes(STELLA_SESSION_UNAVAILABLE_MESSAGE) ? STELLA_SESSION_UNAVAILABLE_MESSAGE : null;

export const modelUnavailableMessage = (modelName: string | null | undefined): string =>
  modelName?.trim()
    ? `${modelName.trim()} is unavailable right now. Try again in a few minutes, or choose another model.`
    : STELLA_COULDNT_ANSWER_MESSAGE;

const CODE_PATTERN = /"code"\s*:\s*"model_unavailable"/u;
const MESSAGE_PATTERN = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/u;

export const modelUnavailableText = (text: string | null | undefined): string | null => {
  if (!text || !CODE_PATTERN.test(text)) return null;
  const quoted = MESSAGE_PATTERN.exec(text)?.[1];
  if (quoted) {
    try {
      const message = (JSON.parse(`"${quoted}"`) as string).trim();
      if (message && message.length <= 400 && !/[{}]/u.test(message)) return message;
    } catch {
      // Fall through to the plain sentence.
    }
  }
  return STELLA_COULDNT_ANSWER_MESSAGE;
};

const NAMED_PATTERN = /\S is unavailable right now\. Try again in a few minutes, or (?:choose|pick) another model\./u;

const NAMED_MODEL = /^(?:Stella couldn't answer: )?(\S.*?) is unavailable right now\. Try again in a few minutes, or (?:choose|pick) another model\.$/u;

export const modelUnavailableModelName = (text: string | null | undefined): string | null =>
  NAMED_MODEL.exec(text?.trim() ?? "")?.[1] ?? null;

export const modelUnavailableNamesModel = (text: string | null | undefined): boolean => {
  const plain = modelUnavailableText(text) ?? text?.trim() ?? "";
  return plain !== STELLA_COULDNT_ANSWER_MESSAGE && NAMED_PATTERN.test(plain);
};

/**
 * A model_unavailable that a retry can't change: the gateway's own sentence (all of Stella's included models
 * refused where the call comes from), not the generic "try again" and not a named model that is down for now.
 * Takes the error text as received, so a sentence without the code never counts.
 */
export const modelUnavailableIsFinal = (text: string | null | undefined): boolean => {
  const plain = modelUnavailableText(text);
  return plain !== null && plain !== STELLA_COULDNT_ANSWER_MESSAGE && !NAMED_PATTERN.test(plain);
};

export const EXECUTION_MISMATCH_MESSAGE =
  "Stella couldn't answer with the model this chat is set to. Choose the model again, or another one, and send your message again.";

const EXECUTION_MISMATCH_PATTERN = /"code"\s*:\s*"execution_mismatch"/u;

/** The gateway refused a cloud turn's request because it named another model than the turn was admitted for. */
export const executionMismatchText = (text: string | null | undefined): string | null =>
  text && EXECUTION_MISMATCH_PATTERN.test(text) ? EXECUTION_MISMATCH_MESSAGE : null;

export const modelUnavailableNotice = (text: string | null | undefined): string | null => {
  const plain = modelUnavailableText(text);
  if (!plain) return null;
  // A final sentence already says Stella can't answer, so it isn't prefixed a second time.
  return plain === STELLA_COULDNT_ANSWER_MESSAGE || modelUnavailableIsFinal(text) ? plain : `Stella couldn't answer: ${plain}`;
};
