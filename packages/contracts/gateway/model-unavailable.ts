export const MODEL_UNAVAILABLE_CODE = "model_unavailable" as const;

export const MODEL_UNAVAILABLE_STATUS = 503;

export const STELLA_COULDNT_ANSWER_MESSAGE = "Stella couldn't answer just now. Try again.";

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

export const modelUnavailableNotice = (text: string | null | undefined): string | null => {
  const plain = modelUnavailableText(text);
  if (!plain) return null;
  return plain === STELLA_COULDNT_ANSWER_MESSAGE ? plain : `Stella couldn't answer: ${plain}`;
};
