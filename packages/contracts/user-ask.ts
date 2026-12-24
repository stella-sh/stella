import type { ActionCard } from "./action-cards.js";

export const USER_ASK_SCHEMA_VERSION = 1 as const;

export const USER_ASK_KINDS = ["question", "secure_input"] as const;

export type UserAskKind = (typeof USER_ASK_KINDS)[number];

const USER_ASK_STATES = [
  "pending",
  "answered",
  "defaulted",
  "answered_late",
  "canceled",
  "expired",
] as const;

export type UserAskState = (typeof USER_ASK_STATES)[number];

export const USER_ASK_OPEN_STATES = ["pending", "defaulted"] as const;

export const USER_ASK_TIERS = ["normal", "urgent"] as const;

export type UserAskTier = (typeof USER_ASK_TIERS)[number];

export const userAskTierFor = (kind: UserAskKind, blocking: boolean): UserAskTier =>
  kind === "secure_input" || blocking ? "urgent" : "normal";

/**
 * Older apps read a four-step level (chat, notify, alert, breakthrough). The tier is stored and
 * sent to them as one of those: normal as 1, urgent as 3 (a sound, without the old app's own
 * repeats; the server repeats urgent pushes itself).
 */
export const USER_ASK_LEGACY_LEVEL: Readonly<Record<UserAskTier, number>> = {
  normal: 1,
  urgent: 3,
};

const LEGACY_URGENT_NAMES: ReadonlySet<string> = new Set(["urgent", "alert", "breakthrough"]);

export const userAskTierOf = (value: unknown): UserAskTier => {
  if (typeof value === "string") {
    if (LEGACY_URGENT_NAMES.has(value)) return "urgent";
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= USER_ASK_LEGACY_LEVEL.urgent ? "urgent" : "normal";
  }
  return typeof value === "number" && value >= USER_ASK_LEGACY_LEVEL.urgent ? "urgent" : "normal";
};

export const USER_ASK_MIN_OPTIONS = 2;
export const USER_ASK_MAX_OPTIONS = 4;
export const USER_ASK_MAX_QUESTIONS = 4;
export const USER_ASK_MAX_RESPONSE_TEXT = 2000;

export const USER_ASK_DEFAULT_TIMEOUT_MS = 3 * 60_000;
export const USER_ASK_MIN_TIMEOUT_MS = 30_000;
export const USER_ASK_MAX_TIMEOUT_MS = 3 * 60_000;
export const USER_ASK_BLOCKING_TTL_MS = 24 * 60 * 60_000;
export const USER_ASK_SECURE_INPUT_TTL_MS = 60 * 60_000;
export const USER_ASK_MAX_NOTE = 300;
export const USER_ASK_MAX_DECLINE_REASON = USER_ASK_MAX_NOTE;

export const userAskTtlMs = (kind: UserAskKind): number =>
  kind === "secure_input" ? USER_ASK_SECURE_INPUT_TTL_MS : USER_ASK_BLOCKING_TTL_MS;

export const normalizeUserAskDeclineReason = (value: unknown): string =>
  typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().slice(0, USER_ASK_MAX_DECLINE_REASON)
    : "";

export const normalizeUserAskNote = normalizeUserAskDeclineReason;

export const userAskDeclinedNote = (reason: string): string =>
  reason
    ? `The user declined this request: "${reason}". Don't ask again for the same thing; continue another way or tell the user what you need instead.`
    : "The user declined this request. Don't ask again for the same thing; continue another way or tell the user what you need instead.";

/** Why a card closed that the user never answered: its task was stopped, failed or finished. */
export const USER_ASK_TASK_STOPPED_REASON = "The task that asked this stopped before it was answered.";

export const USER_ASK_WITHDRAWN_NOTE =
  "This card was taken back because its task counted as stopped. The user did not answer it, so this is neither a yes nor a no. If you still need the answer, make the same call again.";

export const USER_ASK_EXPIRED_NOTE =
  "Timed out: nobody answered this request, so it was closed. Continue another way, or ask again later if it is still needed.";

export const SECURE_VALUE_STORE_KINDS = [
  "keychain",
  "secret_service",
  "protected_file",
] as const;

export type SecureValueStoreKind = (typeof SECURE_VALUE_STORE_KINDS)[number];

export type UserAskStoredSecureValue = Readonly<{
  id: string;
  label: string;
  service: string;
  account: string;
  fieldLabels: readonly string[];
  store: SecureValueStoreKind;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}>;

export const USER_ASK_MAX_SAVED_LABEL = 120;

export type UserAskSaveTarget = Readonly<{
  service: string;
  account?: string;
  label: string;
  replacing?: boolean;
  usingSaved?: boolean;
}>;

export type SavedSecureValueSummary = Readonly<{
  service: string;
  account?: string;
  fields: readonly string[];
}>;

/** What the account has saved that this computer hasn't been let in to: how many, the devices that can let it in, and where that stands. */
export type SavedValuesElsewhere = Readonly<{
  count: number;
  devices: readonly string[];
  state: "not_let_in" | "asked" | "not_now" | "declined" | "removed" | "problem";
}>;

export type SecureInputNotSaved = Readonly<{
  outcome: "not_saved";
  savedHere: readonly SavedSecureValueSummary[];
  reason?: "not_saved" | "no_computer" | "sync_off" | "limit";
  message?: string;
  elsewhere?: SavedValuesElsewhere;
}>;

export const normalizeSavedValuePart = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

export const savedValueLabel = (service: string, account: string): string =>
  (account && service ? `${service} – ${account}` : service || account).slice(
    0,
    USER_ASK_MAX_SAVED_LABEL,
  );

export const savedValueKey = (value: string): string =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "")
    .replace(/[^\p{L}\p{N}@.+_-]+/gu, "")
    .replace(/\.(com|org|net|io|dev|app|ai|co)$/u, "");

const SERVICE_FILLER_WORDS = new Set([
  "a", "an", "the", "my", "our", "your", "of", "for", "to", "on", "at", "in", "and",
  "login", "log", "logon", "signin", "sign", "account", "accounts", "online", "website",
  "site", "web", "app", "portal", "page", "password", "credentials", "credential",
  "www", "http", "https", "com", "org", "net", "io", "dev", "ai", "co", "localhost",
]);

export const savedServiceWords = (value: string, keepFiller = false): string[] => [
  ...new Set(
    value
      .normalize("NFKC")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(
        (word) =>
          word.length > 1 && !/^\d+$/u.test(word) && (keepFiller || !SERVICE_FILLER_WORDS.has(word)),
      ),
  ),
];

export const savedServiceMatch = (
  saved: string,
  asked: string,
): "exact" | "close" | null => {
  const savedKey = savedValueKey(saved);
  const askedKey = savedValueKey(asked);
  if (!savedKey || !askedKey) return null;
  if (savedKey === askedKey) return "exact";
  const savedWords = savedServiceWords(saved);
  const askedWords = savedServiceWords(asked);
  if (savedWords.length === 0 || askedWords.length === 0) return null;
  if (savedWords.join("") === askedWords.join("")) return "close";
  const run = (value: string) => savedServiceWords(value, true).join("");
  const within = (inner: readonly string[], innerRun: string, outer: readonly string[]) =>
    inner.some((word) => word.length >= 3) &&
    (inner.every((word) => outer.includes(word)) ||
      outer.includes(inner.join("")) ||
      outer.includes(innerRun));
  return within(savedWords, run(saved), askedWords) || within(askedWords, run(asked), savedWords)
    ? "close"
    : null;
};

export const clampUserAskTimeoutMs = (value: unknown): number => {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return USER_ASK_DEFAULT_TIMEOUT_MS;
  return Math.min(
    USER_ASK_MAX_TIMEOUT_MS,
    Math.max(USER_ASK_MIN_TIMEOUT_MS, Math.round(numeric)),
  );
};

export const USER_ASK_MAX_FIELDS = 8;

export type UserAskOption = Readonly<{
  id: string;
  label: string;
  hint?: string;
}>;

export const USER_ASK_FIELD_TYPES = ["text", "secret", "code", "choice"] as const;

export type UserAskFieldType = (typeof USER_ASK_FIELD_TYPES)[number];

export type UserAskField = Readonly<{
  id: string;
  label: string;
  type: UserAskFieldType;
  sensitive: boolean;
  placeholder?: string;
  hint?: string;
  optional?: boolean;
  choices?: readonly UserAskOption[];
}>;

export const USER_ASK_PRESETS = ["login", "card"] as const;

export type UserAskPreset = (typeof USER_ASK_PRESETS)[number];

const USER_ASK_PRESET_FIELDS: Record<UserAskPreset, readonly UserAskField[]> = {
  login: [
    { id: "username", label: "Username or email", type: "text", sensitive: false },
    { id: "password", label: "Password", type: "secret", sensitive: true },
  ],
  card: [
    { id: "card_number", label: "Card number", type: "secret", sensitive: true },
    {
      id: "card_expiry",
      label: "Expiry",
      type: "text",
      sensitive: true,
      placeholder: "MM/YY",
    },
    { id: "card_cvc", label: "Security code (CVC)", type: "secret", sensitive: true },
    { id: "postal_code", label: "Billing ZIP / postal code", type: "text", sensitive: true },
  ],
};

export const userAskPresetFields = (preset: unknown): readonly UserAskField[] =>
  typeof preset === "string" && (USER_ASK_PRESETS as readonly string[]).includes(preset)
    ? USER_ASK_PRESET_FIELDS[preset as UserAskPreset]
    : [];

export type UserAskFieldInputKind =
  | "username"
  | "email"
  | "password"
  | "card_number"
  | "card_expiry"
  | "card_cvc"
  | "postal_code"
  | "one_time_code"
  | "plain";

const INPUT_KIND_PATTERNS: readonly (readonly [UserAskFieldInputKind, RegExp])[] = [
  ["card_number", /^(card_?(number|no|num)|cc_?(number|num)|pan)$/],
  ["card_expiry", /^(card_?)?(expiry|expiration|exp)(_?date)?$|^cc_?exp$/],
  ["card_cvc", /^(card_?)?(cvc|cvv|cvc2|cvv2|csc|security_?code)$/],
  ["postal_code", /^(billing_?)?(postal_?code|post_?code|zip(_?code)?)$/],
  ["email", /^e_?mail$/],
  ["username", /^(user(name)?|login|user_?id)$/],
  ["password", /^(pass(word)?|pwd)$/],
];

export const userAskFieldInputKind = (
  field: Pick<UserAskField, "id" | "type">,
): UserAskFieldInputKind => {
  if (field.type === "code") return "one_time_code";
  if (field.type === "choice") return "plain";
  const id = field.id.toLowerCase();
  for (const [kind, pattern] of INPUT_KIND_PATTERNS) {
    if (pattern.test(id)) return kind;
  }
  return field.type === "secret" ? "password" : "plain";
};

export type UserAskQuestion = Readonly<{
  id: string;
  question: string;
  detail?: string;
  options: readonly UserAskOption[];
  defaultChoiceId?: string;
}>;

export type UserAskQuestionDetail = Readonly<{
  kind: "question";
  questions: readonly UserAskQuestion[];
  computerBound?: true;
  /** Drawn as this card (contracts action-cards); the questions are what an app that doesn't know it shows. */
  card?: ActionCard;
}>;

export type UserAskSecureInputDetail = Readonly<{
  kind: "secure_input";
  purpose: string;
  detail?: string;
  fields: readonly UserAskField[];
  save?: UserAskSaveTarget;
  computerBound?: true;
}>;

export const userAskFieldIsRememberable = (field: UserAskField): boolean =>
  field.type !== "code";

export const userAskOffersRemember = (detail: UserAskDetail): boolean =>
  detail.kind === "secure_input" &&
  detail.save !== undefined &&
  detail.fields.some(
    (field) => field.sensitive && userAskFieldIsRememberable(field),
  );

export type UserAskDetail = UserAskQuestionDetail | UserAskSecureInputDetail;

/**
 * A computer-bound card needs the person at the computer that asked (a CAPTCHA or sign-in in its browser, a dialog on
 * its screen): it shows only on that computer's screen, and never pushes to a phone or shows on other devices.
 */
export const userAskComputerBound = (detail: UserAskDetail | null | undefined): boolean => detail?.computerBound === true;

/** A card's detail as an older backend accepts it (its detail parser refuses fields it doesn't know). */
export const userAskDetailForOlderBackend = (detail: UserAskDetail): UserAskDetail => {
  if (detail.computerBound !== true && !(detail.kind === "question" && detail.card)) return detail;
  const { computerBound: _bound, ...rest } = detail as UserAskQuestionDetail;
  if (rest.kind !== "question") return rest as UserAskDetail;
  const { card: _card, ...plain } = rest;
  return plain;
};

export const userAskCardOf = (detail: UserAskDetail | null | undefined): ActionCard | undefined =>
  detail?.kind === "question" ? detail.card : undefined;

/** Whether a card from `originDeviceId` shows on `deviceId` (undefined: a phone or the web, which hold no asks). */
export const userAskShowsOn = (ask: Pick<UserAsk, "detail" | "originDeviceId">, deviceId: string | undefined): boolean =>
  !userAskComputerBound(ask.detail) || (deviceId !== undefined && deviceId === ask.originDeviceId);

export const USER_ASK_CLOUD_ORIGIN_DEVICE_ID = "stella-cloud";

export const USER_ASK_SEAL_ALGORITHM =
  "x25519-hkdf-sha256-aes-256-gcm-v1" as const;
export const USER_ASK_HYBRID_SEAL_ALGORITHM =
  "xwing-mlkem768-x25519-hkdf-sha256-aes-256-gcm-v1" as const;

export type UserAskSealAlgorithm =
  | typeof USER_ASK_SEAL_ALGORITHM
  | typeof USER_ASK_HYBRID_SEAL_ALGORITHM;

export type UserAskRecipientKey = Readonly<{
  algorithm: typeof USER_ASK_SEAL_ALGORITHM;
  keyId: string;
  publicKey: string;
  hybridPublicKey?: string;
}>;

export type UserAskClassicalSealedValue = Readonly<{
  algorithm: typeof USER_ASK_SEAL_ALGORITHM;
  keyId: string;
  clientPublicKey: string;
  iv: string;
  ciphertext: string;
}>;

export type UserAskHybridSealedValue = Readonly<{
  algorithm: typeof USER_ASK_HYBRID_SEAL_ALGORITHM;
  keyId: string;
  encapsulation: string;
  iv: string;
  ciphertext: string;
}>;

export type UserAskSealedValue = UserAskClassicalSealedValue | UserAskHybridSealedValue;

export type UserAsk = Readonly<{
  schemaVersion: typeof USER_ASK_SCHEMA_VERSION;
  askId: string;
  kind: UserAskKind;
  conversationId: string;
  threadId: string;
  toolCallId: string;
  agentLabel?: string;
  originDeviceId: string;
  revision: number;
  state: UserAskState;
  tier: UserAskTier;
  blocking: boolean;
  deadlineAt?: number;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  detail: UserAskDetail;
  recipientKey?: UserAskRecipientKey;
  relayed?: boolean;
}>;

export type UserAskSummary = Readonly<
  Pick<
    UserAsk,
    | "schemaVersion"
    | "askId"
    | "kind"
    | "conversationId"
    | "threadId"
    | "state"
    | "tier"
    | "blocking"
    | "revision"
    | "createdAt"
    | "updatedAt"
  > & {
    title: string;
    deadlineAt?: number;
  }
>;

export type UserAskAnswerFieldValue =
  | Readonly<{ fieldId: string; kind: "plain"; value: string }>
  | Readonly<{ fieldId: string; kind: "sealed"; sealed: UserAskSealedValue }>;

export const USER_ASK_RESPONSE_KINDS = ["option", "text", "skipped"] as const;

export type UserAskQuestionResponse =
  | Readonly<{ questionId: string; kind: "option"; choiceId: string }>
  | Readonly<{ questionId: string; kind: "text"; text: string }>
  | Readonly<{ questionId: string; kind: "skipped" }>;

export type UserAskAnswer =
  | Readonly<{
      askId: string;
      revision: number;
      kind: "questions";
      responses: readonly UserAskQuestionResponse[];
      answeredOnDeviceId?: string;
    }>
  | Readonly<{
      askId: string;
      revision: number;
      kind: "fields";
      fields: readonly UserAskAnswerFieldValue[];
      remember?: boolean;
      note?: string;
      answeredOnDeviceId?: string;
    }>;

export type UserAskSavedValueNote = Readonly<{
  label: string;
  account?: string;
  reused: boolean;
  remembered: boolean;
  replaced?: boolean;
  savedAt?: number;
  service?: string;
  askedService?: string;
  fromSaved?: readonly string[];
  synced?: boolean;
}>;

export type UserAskResolution =
  | Readonly<{
      outcome: "answered";
      askId: string;
      responses?: readonly UserAskQuestionResponse[];
      values?: Readonly<Record<string, string>>;
      handles?: Readonly<Record<string, string>>;
      asHandles?: readonly string[];
      freshUntil?: number;
      heldBy?: "cloud_task";
      saved?: UserAskSavedValueNote;
      userNote?: string;
      answeredAt: number;
      late?: boolean;
    }>
  | Readonly<{
      outcome: "defaulted";
      askId: string;
      responses: readonly UserAskQuestionResponse[];
      defaultedAt: number;
      note: string;
    }>
  | Readonly<{
      outcome: "canceled" | "expired" | "declined";
      askId: string;
      at: number;
      note: string;
      reason?: string;
    }>;

/** What makes two asks of one task the same card to the user, whatever call or workspace asked. */
export const userAskCardKey = (detail: UserAskDetail): string =>
  detail.kind === "question"
    ? detail.card
      ? // How long its price holds and its picture are made anew by every call.
        JSON.stringify([detail.kind, { ...detail.card, validUntil: undefined, image: undefined }])
      : JSON.stringify([
          detail.kind,
          userAskQuestionsOf(detail).map((question) => [question.question, question.detail ?? "", question.options.map((option) => [option.label, option.hint ?? ""])]),
        ])
    : JSON.stringify([detail.kind, detail.save?.service ?? "", detail.save?.account ?? "", detail.save?.replacing === true, detail.purpose]);

/**
 * A card that outlives the call that showed it: the user still has it, and what they do with it reaches the task as a
 * message. Only a cloud task on Stella's own runner gets this; every other host waits in the call.
 */
export type UserAskWaiting = Readonly<{ outcome: "waiting"; askId: string; note: string }>;

/** A call whose card the task asked for again: one answer to an approval or payment is for one call, the last that asked. */
export type UserAskTakenOver = Readonly<{ outcome: "taken_over"; askId: string; note: string }>;

export const USER_ASK_TAKEN_OVER_NOTE =
  "Another call of yours asked for exactly the same and has this card now, so nothing was approved for this call. Don't do it for this call. If it is really meant twice, ask again once the other one is settled and say in the card that it is a second one.";

export const userAskWaitingNote = (tool: string): string =>
  `The user hasn't answered yet and the card stays open for them. Don't ask again or show another card for it: carry on with what doesn't depend on it, or end your turn without a report. You get a message when they answer, decline or let it expire${
    tool === "request_secure_input" ? ", and then the same request_secure_input call returns the values" : ""
  }.`;

export const userAskDefaultedNote = (choiceLabels: readonly string[]): string =>
  choiceLabels.length === 1
    ? `Went with "${choiceLabels[0]}" — you didn't answer in time. Tell me if you want something else and I'll adapt.`
    : `Went with the defaults (${choiceLabels
        .map((label) => `"${label}"`)
        .join(", ")}) — you didn't answer in time. Tell me if you want something else and I'll adapt.`;

export const userAskIsOpen = (state: UserAskState): boolean =>
  (USER_ASK_OPEN_STATES as readonly UserAskState[]).includes(state);

export const userAskAwaitsAnswer = (state: UserAskState): boolean =>
  state === "pending";

export const userAskAcceptsAnswer = (state: UserAskState): boolean =>
  state === "pending" || state === "defaulted";

export const USER_ASK_PUSH_KIND = "user_ask" as const;
export const USER_ASK_PUSH_CATEGORY = "user_ask" as const;

export type UserAskPushPayload = Readonly<{
  kind: typeof USER_ASK_PUSH_KIND;
  askId: string;
  conversationId: string;
  tier: UserAskTier;
  level: number;
}>;

export const USER_ASK_SECRET_HANDLE_PREFIX = "stella-secret:";

export const isUserAskSecretHandle = (value: unknown): value is string =>
  typeof value === "string" &&
  value.startsWith(USER_ASK_SECRET_HANDLE_PREFIX) &&
  value.length > USER_ASK_SECRET_HANDLE_PREFIX.length;

export const SECURE_VALUE_TARGET_KINDS = [
  "browser_field",
  "command",
  "keychain",
] as const;

export type SecureValueTargetKind = (typeof SECURE_VALUE_TARGET_KINDS)[number];

export type SecureValueTarget =
  | Readonly<{
      kind: "browser_field";
      selector: string;
      tabId?: string;
      backend?: "in-app" | "external";
      mode?: "fill" | "move" | "clear";
    }>
  | Readonly<{
      kind: "command";
      command: string;
      placeholder?: string;
      cwd?: string;
    }>
  | Readonly<{ kind: "keychain"; service: string; account: string }>;

export type SecureValueUseReceipt = Readonly<{
  handle: string;
  target: SecureValueTargetKind;
  usedAt: number;
  detail: string;
  ok: boolean;
}>;

export const normalizeUserAskOptions = (
  input: unknown,
): readonly UserAskOption[] => {
  const rows = Array.isArray(input) ? input : [];
  const seen = new Set<string>();
  const options: UserAskOption[] = [];
  for (const row of rows) {
    if (options.length >= USER_ASK_MAX_OPTIONS) break;
    const source =
      typeof row === "string"
        ? { id: row, label: row }
        : ((row ?? {}) as Partial<UserAskOption>);
    const label = String(source.label ?? source.id ?? "").trim();
    if (!label) continue;
    const baseId = String(source.id ?? label)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48);
    let id = baseId || `option_${options.length + 1}`;
    while (seen.has(id)) id = `${id}_${options.length + 1}`;
    seen.add(id);
    const hint = source.hint ? String(source.hint).trim() : "";
    options.push({ id, label, ...(hint ? { hint } : {}) });
  }
  return options;
};

const LEGACY_SOMETHING_ELSE_OPTION_ID = "something_else";

const questionId = (value: unknown, index: number): string => {
  const id = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return id || `q${index + 1}`;
};

const normalizeQuestion = (
  input: unknown,
  index: number,
): UserAskQuestion | null => {
  if (!input || typeof input !== "object") return null;
  const source = input as Record<string, unknown>;
  const question = typeof source.question === "string" ? source.question.trim() : "";
  if (!question) return null;
  const options = normalizeUserAskOptions(source.options).filter(
    (option) => option.id !== LEGACY_SOMETHING_ELSE_OPTION_ID,
  );
  if (options.length === 0) return null;
  const detail = typeof source.detail === "string" ? source.detail.trim() : "";
  const requestedDefault = String(
    source.defaultChoiceId ?? source.default_choice ?? source.defaultChoice ?? "",
  ).trim();
  const defaultOption = options.find(
    (option) =>
      option.id === requestedDefault ||
      option.id === normalizeUserAskOptions([requestedDefault])[0]?.id,
  );
  return {
    id: questionId(source.id, index),
    question,
    ...(detail ? { detail } : {}),
    options,
    ...(defaultOption ? { defaultChoiceId: defaultOption.id } : {}),
  };
};

export const normalizeUserAskQuestions = (
  input: unknown,
): readonly UserAskQuestion[] => {
  if (!input || typeof input !== "object") return [];
  const source = input as Record<string, unknown>;
  const rows = Array.isArray(source.questions) ? source.questions : [source];
  const seen = new Set<string>();
  const questions: UserAskQuestion[] = [];
  for (const row of rows) {
    if (questions.length >= USER_ASK_MAX_QUESTIONS) break;
    const question = normalizeQuestion(row, questions.length);
    if (!question) continue;
    let id = question.id;
    while (seen.has(id)) id = `${id}_${questions.length + 1}`;
    seen.add(id);
    questions.push(id === question.id ? question : { ...question, id });
  }
  return questions;
};

export const userAskQuestionsOf = (
  detail: UserAskDetail,
): readonly UserAskQuestion[] =>
  detail.kind === "question" ? detail.questions : [];

export const userAskTitleOf = (detail: UserAskDetail): string =>
  detail.kind === "question"
    ? (detail.questions[0]?.question ?? "")
    : detail.purpose;

export const userAskHasDefaults = (detail: UserAskDetail): boolean =>
  detail.kind === "question" && detail.questions.length > 0;

export const userAskDefaultResponses = (
  detail: UserAskDetail,
): readonly UserAskQuestionResponse[] =>
  userAskQuestionsOf(detail).map((question) => ({
    questionId: question.id,
    kind: "option" as const,
    choiceId: question.defaultChoiceId ?? question.options[0]?.id ?? "",
  }));

export const userAskOptionLabel = (
  question: UserAskQuestion,
  choiceId: string,
): string =>
  question.options.find((option) => option.id === choiceId)?.label ?? choiceId;

export const userAskDefaultedResolution = (
  askId: string,
  detail: UserAskDetail,
  defaultedAt: number,
): UserAskResolution => {
  const questions = userAskQuestionsOf(detail);
  const responses = userAskDefaultResponses(detail);
  const labels = responses.map((response, index) =>
    response.kind === "option"
      ? userAskOptionLabel(questions[index]!, response.choiceId)
      : "",
  );
  return {
    outcome: "defaulted",
    askId,
    responses,
    defaultedAt,
    note: userAskDefaultedNote(labels),
  };
};

export const validateUserAskResponses = (
  detail: UserAskDetail,
  input: unknown,
): readonly UserAskQuestionResponse[] => {
  if (detail.kind !== "question") {
    throw new Error("This ask needs field values, not answers to questions.");
  }
  const rows = Array.isArray(input) ? input : [];
  const byId = new Map<string, UserAskQuestionResponse>();
  for (const row of rows) {
    const source = (row ?? {}) as Record<string, unknown>;
    const id = typeof source.questionId === "string" ? source.questionId : "";
    const question = detail.questions.find((candidate) => candidate.id === id);
    if (!question) throw new Error("That answer is for a question this ask did not ask.");
    if (byId.has(id)) throw new Error("That question was answered twice.");
    if (source.kind === "option") {
      const choiceId = typeof source.choiceId === "string" ? source.choiceId : "";
      if (!question.options.some((option) => option.id === choiceId)) {
        throw new Error("That is not one of the offered options.");
      }
      byId.set(id, { questionId: id, kind: "option", choiceId });
      continue;
    }
    if (source.kind === "text") {
      const text =
        typeof source.text === "string"
          ? source.text.trim().slice(0, USER_ASK_MAX_RESPONSE_TEXT)
          : "";
      byId.set(
        id,
        text ? { questionId: id, kind: "text", text } : { questionId: id, kind: "skipped" },
      );
      continue;
    }
    if (source.kind === "skipped") {
      byId.set(id, { questionId: id, kind: "skipped" });
      continue;
    }
    throw new Error("That answer does not match the question.");
  }
  return detail.questions.map(
    (question) =>
      byId.get(question.id) ?? { questionId: question.id, kind: "skipped" as const },
  );
};

export type UserAskReadableAnswer = Readonly<{
  question: string;
  choice?: string;
  label?: string;
  text?: string;
  skipped?: true;
}>;

export const userAskReadableAnswers = (
  questions: readonly UserAskQuestion[],
  responses: readonly UserAskQuestionResponse[],
): readonly UserAskReadableAnswer[] =>
  questions.map((question) => {
    const response = responses.find((entry) => entry.questionId === question.id);
    if (!response || response.kind === "skipped") {
      return { question: question.question, skipped: true };
    }
    if (response.kind === "text") {
      return { question: question.question, text: response.text };
    }
    return {
      question: question.question,
      choice: response.choiceId,
      label: userAskOptionLabel(question, response.choiceId),
    };
  });

export const toUserAskSummary = (ask: UserAsk): UserAskSummary => ({
  schemaVersion: ask.schemaVersion,
  askId: ask.askId,
  kind: ask.kind,
  conversationId: ask.conversationId,
  threadId: ask.threadId,
  state: ask.state,
  tier: ask.tier,
  blocking: ask.blocking,
  revision: ask.revision,
  createdAt: ask.createdAt,
  updatedAt: ask.updatedAt,
  title: userAskTitleOf(ask.detail),
  ...(ask.deadlineAt === undefined ? {} : { deadlineAt: ask.deadlineAt }),
});

export const USER_ASK_SEAL_PURPOSE = "stella-user-ask-secure-input" as const;

export const USER_ASK_SEAL_PUBLIC_KEY_BYTES = 32;
export const USER_ASK_SEAL_IV_BYTES = 12;
export const USER_ASK_SEAL_TAG_BYTES = 16;
export const USER_ASK_SEAL_KEY_BYTES = 32;
export const USER_ASK_SEAL_MAX_PLAINTEXT_BYTES = 4096;

export const USER_ASK_HYBRID_PUBLIC_KEY_BYTES = 1216;
export const USER_ASK_HYBRID_ENCAPSULATION_BYTES = 1120;

export type UserAskSealBinding = Readonly<{
  askId: string;
  keyId: string;
  fieldId: string;
  algorithm?: UserAskSealAlgorithm;
}>;

export type UserAskSealKdfInputs = Readonly<{
  aad: Uint8Array;
  salt: Uint8Array;
  info: Uint8Array;
  keyLengthBytes: number;
}>;

const sealStableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => sealStableJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${sealStableJson(entry)}`)
    .join(",")}}`;
};

const sealUtf8Bytes = (value: string): Uint8Array => {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    let codePoint = value.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && index + 1 < value.length) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = (codePoint - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        index += 1;
      }
    }
    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
};

export const sealBindingBytes = (value: unknown): Uint8Array => sealUtf8Bytes(sealStableJson(value));

export const userAskSealAadString = (binding: UserAskSealBinding): string =>
  sealStableJson({
    schemaVersion: USER_ASK_SCHEMA_VERSION,
    purpose: USER_ASK_SEAL_PURPOSE,
    algorithm: binding.algorithm ?? USER_ASK_SEAL_ALGORITHM,
    askId: binding.askId,
    keyId: binding.keyId,
    fieldId: binding.fieldId,
  });

export const userAskSealAad = (binding: UserAskSealBinding): Uint8Array =>
  sealUtf8Bytes(userAskSealAadString(binding));

export const userAskSealSalt = (aadSha256Hex: string): Uint8Array =>
  sealUtf8Bytes(aadSha256Hex.trim().toLowerCase());

export const userAskSealKdfInputs = (args: {
  binding: UserAskSealBinding;
  sha256Hex: (bytes: Uint8Array) => string;
}): UserAskSealKdfInputs => {
  const aad = userAskSealAad(args.binding);
  return {
    aad,
    salt: userAskSealSalt(args.sha256Hex(aad)),
    info: aad,
    keyLengthBytes: USER_ASK_SEAL_KEY_BYTES,
  };
};

