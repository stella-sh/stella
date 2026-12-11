/**
 * The managed relay's answer when nothing could serve a Stella model request (every host, and
 * when Stella picked the model every fallback model, refused, failed or couldn't be reached):
 * HTTP 503 with this code and a plain message. Nothing is charged for it.
 */
export const MODEL_UNAVAILABLE_CODE = "model_unavailable" as const;

export const MODEL_UNAVAILABLE_STATUS = 503;

/**
 * What the user reads when Stella picked the model: no model name, nothing to choose, just
 * try again. The only wording a model Stella picked ever shows.
 */
export const STELLA_COULDNT_ANSWER_MESSAGE = "Stella couldn't answer just now. Try again.";

/**
 * What the user reads: with `modelName` (the display name of a model the user chose from the
 * model list, "DeepSeek V4.1 Flash") it names it and offers another; without, the plain sentence.
 */
export const modelUnavailableMessage = (modelName: string | null | undefined): string =>
  modelName?.trim()
    ? `${modelName.trim()} is unavailable right now. Try again in a few minutes, or choose another model.`
    : STELLA_COULDNT_ANSWER_MESSAGE;

const CODE_PATTERN = /"code"\s*:\s*"model_unavailable"/u;
const MESSAGE_PATTERN = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/u;

/**
 * The plain message of the gateway's `model_unavailable` refusal inside a model error as an
 * SDK reports it (`503: {"code":"model_unavailable","message":"…"}`, or the whole body), else
 * null, so a chat shows that sentence instead of the raw status and JSON.
 */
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

/**
 * The refusal names a model the user chose, so offering another model makes sense. Takes the
 * gateway's error as an SDK reports it or the plain sentence a client already took out of it.
 */
export const modelUnavailableNamesModel = (text: string | null | undefined): boolean => {
  const plain = modelUnavailableText(text) ?? text?.trim() ?? "";
  return plain !== STELLA_COULDNT_ANSWER_MESSAGE && NAMED_PATTERN.test(plain);
};

/**
 * A failed reply's notice when the model was unavailable, else null: the plain sentence as it
 * is, or "Stella couldn't answer: <model> is unavailable…" for a model the user chose.
 */
export const modelUnavailableNotice = (text: string | null | undefined): string | null => {
  const plain = modelUnavailableText(text);
  if (!plain) return null;
  return plain === STELLA_COULDNT_ANSWER_MESSAGE ? plain : `Stella couldn't answer: ${plain}`;
};
