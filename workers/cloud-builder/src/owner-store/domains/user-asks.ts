import {
  USER_ASK_TASK_STOPPED_REASON,
  USER_ASK_BLOCKING_TTL_MS,
  USER_ASK_FIELD_TYPES,
  USER_ASK_KINDS,
  USER_ASK_MAX_FIELDS,
  USER_ASK_LEGACY_LEVEL,
  USER_ASK_MAX_OPTIONS,
  USER_ASK_MAX_QUESTIONS,
  USER_ASK_MAX_RESPONSE_TEXT,
  USER_ASK_RESPONSE_KINDS,
  USER_ASK_MIN_OPTIONS,
  USER_ASK_PUSH_CATEGORY,
  USER_ASK_PUSH_KIND,
  USER_ASK_SCHEMA_VERSION,
  USER_ASK_HYBRID_ENCAPSULATION_BYTES,
  USER_ASK_HYBRID_PUBLIC_KEY_BYTES,
  USER_ASK_HYBRID_SEAL_ALGORITHM,
  USER_ASK_SEAL_ALGORITHM,
  clampUserAskTimeoutMs,
  normalizeUserAskDeclineReason,
  normalizeUserAskNote,
  USER_ASK_MAX_NOTE,
  userAskTtlMs,
  normalizeUserAskQuestions,
  toUserAskSummary,
  userAskAcceptsAnswer,
  userAskCardKey,
  userAskDeclinedNote,
  USER_ASK_EXPIRED_NOTE,
  userAskHasDefaults,
  userAskIsOpen,
  userAskQuestionsOf,
  userAskReadableAnswers,
  userAskTierFor,
  userAskTierOf,
  userAskTitleOf,
  validateUserAskResponses,
  type UserAsk,
  type UserAskAnswer,
  type UserAskAnswerFieldValue,
  type UserAskDetail,
  type UserAskField,
  type UserAskKind,
  type UserAskPushPayload,
  type UserAskQuestionResponse,
  type UserAskRecipientKey,
  type UserAskSealedValue,
  type UserAskState,
  type UserAskSummary,
  type UserAskTier,
  USER_ASK_CLOUD_ORIGIN_DEVICE_ID,
  userAskComputerBound,
} from "@stella/contracts/user-ask";
import { actionCardOutcomeOf, normalizeActionCard } from "@stella/contracts/action-cards";
import { expoPushEnabled } from "../../push-expo.js";
import {
  USER_ASK_NOTIFICATION_THREAD,
  USER_ASK_PUSH_CAPABILITY,
  formatUserAskReplyToken,
  parseUserAskReplyToken,
  userAskAnswerFromNotificationReply,
  userAskNotificationPlan,
  userAskReplyLabel,
  type UserAskActionablePushData,
  type UserAskNotificationPlatform,
} from "@stella/contracts/user-ask-notification";
import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { PI_LATE_ANSWER_PREFIX } from "@stella/contracts/pi-chat";
import { AGENT_MESSAGE_MAX_CHARS } from "@stella/contracts/agent-directory";
import {
  array,
  boolean,
  empty,
  json,
  literal,
  number,
  object,
  optional,
  string,
  type Parser,
} from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type {
  OwnerCaller,
  OwnerContext,
  OwnerDbReader,
  OwnerDomain,
} from "../registry.js";
import { deliverLateAskAnswer } from "./agent-threads.js";
import { agentChangeHooks } from "./agent-events.js";
import { livePushTokens, sendPushTickets, type LivePushToken } from "./devices.js";
import { signUserAskReplyRoute } from "../../user-asks/reply-route-signature.js";

const MAX_OPEN_ASKS = 32;
const MAX_SEALED_CIPHERTEXT = 16 * 1024;
const MAX_PLAIN_VALUE = 4 * 1024;
const RESOLVED_WINDOW_MS = 10 * 60_000;
const MAX_RESOLVED = 24;
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const PUSH_WINDOW_MS = 60 * 60_000;
const PUSH_RETENTION_MS = 25 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
const MINUTES_PER_DAY = 24 * 60;
const ANDROID_CHANNEL = "user-ask";
const ANDROID_URGENT_CHANNEL = "user-ask-breakthrough";
const COALESCE_WINDOW_MS = 60_000;
const PUSH_BUDGET_PER_HOUR = 20;
const PRESENT_GRACE_MS = 2 * 60_000;
const URGENT_REPEAT_DELAYS_MS = [2, 3, 5, 10, 20, 30].map((minutes) => minutes * 60_000);
const REPLY_SECRET_BYTES = 32;

export { USER_ASK_CLOUD_ORIGIN_DEVICE_ID };

const isCloudOrigin = (originDeviceId: string): boolean =>
  originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID;

export const USER_ASKS_DEFAULT_JOB = "userAsks.default";
export const USER_ASKS_EXPIRE_JOB = "userAsks.expire";
export const USER_ASKS_REPEAT_JOB = "userAsks.repeat";
export const USER_ASKS_SWEEP_JOB = "userAsks.sweep";
export const USER_ASKS_CLOUD_ESCALATE_JOB = "userAsks.cloudEscalate";
export const USER_ASKS_DELIVER_LATE_JOB = "userAsks.deliverLate";
export const USER_ASKS_ANNOUNCE_JOB = "userAsks.announce";

const CLOUD_ORCHESTRATOR_ASK_THREAD_ID = AGENT_IDS.ORCHESTRATOR;

const deliverLateJobId = (askId: string): string =>
  `${USER_ASKS_DELIVER_LATE_JOB}:${askId}`;

const announceJobId = (askId: string): string =>
  `${USER_ASKS_ANNOUNCE_JOB}:${askId}`;

export const USER_ASKS_MIGRATION = {
  id: "userAsks.1-init",
  statements: [
    `CREATE TABLE user_asks (
       ask_id TEXT PRIMARY KEY,
       kind TEXT NOT NULL,
       conversation_id TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       tool_call_id TEXT NOT NULL,
       agent_label TEXT,
       origin_device_id TEXT NOT NULL,
       state TEXT NOT NULL,
       urgency INTEGER NOT NULL,
       escalation_level INTEGER NOT NULL,
       blocking INTEGER NOT NULL,
       deadline_at INTEGER,
       expires_at INTEGER NOT NULL,
       revision INTEGER NOT NULL,
       next_escalation_at INTEGER,
       local_offset_minutes INTEGER,
       detail TEXT NOT NULL,
       recipient_key TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE UNIQUE INDEX user_asks_tool_call ON user_asks (tool_call_id)`,
    `CREATE INDEX user_asks_state ON user_asks (state, created_at DESC)`,
    `CREATE TABLE user_ask_answers (
       ask_id TEXT PRIMARY KEY,
       answer_kind TEXT NOT NULL,
       choice_id TEXT,
       answer_text TEXT,
       fields TEXT,
       answered_on_device_id TEXT,
       late INTEGER NOT NULL,
       answered_at INTEGER NOT NULL
     )`,
    `CREATE TABLE user_ask_policy (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       policy TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE user_ask_pushes (
       push_id TEXT PRIMARY KEY,
       ask_id TEXT NOT NULL,
       level INTEGER NOT NULL,
       sent_at INTEGER NOT NULL
     )`,
    `CREATE INDEX user_ask_pushes_sent_at ON user_ask_pushes (sent_at DESC)`,
  ],
};

export const USER_ASKS_POLICY_TIME_ZONE_MIGRATION = {
  id: "userAsks.2-policy-time-zone",
  statements: [`ALTER TABLE user_ask_policy ADD COLUMN time_zone TEXT`],
};

export const USER_ASKS_ANSWER_REVISION_MIGRATION = {
  id: "userAsks.3-answer-revision",
  statements: [`ALTER TABLE user_ask_answers ADD COLUMN answer_revision INTEGER`],
};

export const USER_ASKS_QUESTION_RESPONSES_MIGRATION = {
  id: "userAsks.4-question-responses",
  statements: [`ALTER TABLE user_ask_answers ADD COLUMN responses TEXT`],
};

export const USER_ASKS_REPLY_TOKEN_MIGRATION = {
  id: "userAsks.5-reply-token",
  statements: [`ALTER TABLE user_asks ADD COLUMN reply_secret TEXT`],
};

export const USER_ASKS_ANSWER_REMEMBER_MIGRATION = {
  id: "userAsks.7-answer-remember",
  statements: [`ALTER TABLE user_ask_answers ADD COLUMN remember INTEGER`],
};

export const USER_ASKS_CLOSE_REASON_MIGRATION = {
  id: "userAsks.6-close-reason",
  statements: [`ALTER TABLE user_asks ADD COLUMN close_reason TEXT`],
};

export const USER_ASKS_TURN_ATTEMPT_MIGRATION = {
  id: "userAsks.8-turn-attempt",
  statements: [
    `ALTER TABLE user_asks ADD COLUMN turn_attempt TEXT`,
    `CREATE INDEX IF NOT EXISTS user_asks_turn_attempt ON user_asks (turn_attempt)
       WHERE turn_attempt IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS user_ask_retired_turns (
       turn_attempt TEXT PRIMARY KEY,
       retired_at INTEGER NOT NULL
     )`,
  ],
};

/**
 * A card of a task on Stella's own runner outlives the call and the workspace that showed it. `turn_attempt` says how
 * what the user does with it reaches the task: `pi:` a call waits for it (and a message follows if none reads it),
 * `pi-later:` no call waits, so a message goes at once, `pi-told:` the task has it or no longer needs it. After the
 * turn comes `#reader#call`, the request that has the card: ending a call takes back only its own card, and one answer
 * to an approval or payment is for one request. The reader is random, because some models number their calls anew.
 */
const TASK_ASK_LIVE = "pi:";
const TASK_ASK_LATER = "pi-later:";
const TASK_ASK_TOLD = "pi-told:";
const TASK_ASK_READ_GRACE_MS = 45_000;
/** How long a card closed while nobody read it still answers the same request. */
const TASK_ASK_CONTINUE_MS = 60 * 60_000;

const taskAskState = (row: Pick<AskRow, "turn_attempt">): "live" | "later" | "told" | null => {
  const attempt = row.turn_attempt ?? "";
  if (attempt.startsWith(TASK_ASK_LIVE)) return "live";
  if (attempt.startsWith(TASK_ASK_LATER)) return "later";
  return attempt.startsWith(TASK_ASK_TOLD) ? "told" : null;
};

const taskAskHolder = (row: Pick<AskRow, "turn_attempt">): { reader: string; callId: string } => {
  const [, reader = "", ...call] = (row.turn_attempt ?? "").split("#");
  return { reader, callId: call.join("#") };
};

type AskRow = {
  ask_id: string;
  kind: string;
  conversation_id: string;
  thread_id: string;
  tool_call_id: string;
  agent_label: string | null;
  origin_device_id: string;
  state: string;
  urgency: number;
  escalation_level: number;
  blocking: number;
  deadline_at: number | null;
  expires_at: number;
  revision: number;
  next_escalation_at: number | null;
  local_offset_minutes: number | null;
  detail: string;
  recipient_key: string | null;
  reply_secret: string | null;
  close_reason?: string | null;
  turn_attempt?: string | null;
  created_at: number;
  updated_at: number;
};

type AnswerRow = {
  ask_id: string;
  answer_kind: string;
  choice_id: string | null;
  answer_text: string | null;
  fields: string | null;
  answered_on_device_id: string | null;
  late: number;
  answered_at: number;
  answer_revision: number | null;
  responses: string | null;
  remember?: number | null;
};

type StoredAnswer = {
  answer: UserAskAnswer;
  late: boolean;
  answeredAt: number;
};

const defaultJobId = (askId: string): string => `${USER_ASKS_DEFAULT_JOB}:${askId}`;
const expireJobId = (askId: string): string => `${USER_ASKS_EXPIRE_JOB}:${askId}`;
const repeatJobId = (askId: string): string => `${USER_ASKS_REPEAT_JOB}:${askId}`;
const cloudEscalateJobId = (askId: string): string =>
  `${USER_ASKS_CLOUD_ESCALATE_JOB}:${askId}`;

const log = (
  level: "info" | "error",
  event: string,
  fields: Record<string, unknown>,
): void => console[level](JSON.stringify({ service: "owner-user-asks", event, ...fields }));

/** "unknown" for a card that can't be read: counting cards never stops one from closing. */
const cardKind = (kind: unknown, readDetail: () => unknown): "question" | "approval" | "payment" | "login" | "unknown" => {
  if (kind === "secure_input") return "login";
  try {
    const { card } = readDetail() as { card?: { type?: unknown } };
    return !card ? "question" : card.type === "payment" ? "payment" : "approval";
  } catch {
    return "unknown";
  }
};

/** Who asked: tasks on Stella's own runner mark their cards, the cloud's chat asks as itself, other cloud tasks are Claude Code. */
const cardSource = (row: Pick<AskRow, "origin_device_id" | "thread_id" | "turn_attempt">): "runner" | "claude-code" | "chat" | "desktop" =>
  !isCloudOrigin(row.origin_device_id)
    ? "desktop"
    : /^pi(?:-later|-told)?:/u.test(row.turn_attempt ?? "")
      ? "runner"
      : row.thread_id === CLOUD_ORCHESTRATOR_ASK_THREAD_ID
        ? "chat"
        : "claude-code";

/** One line for each thing that happens to a card, to count them by. Never what a card says or what was answered. */
const logCard = (
  event: "user_ask_opened" | "user_ask_continued" | "user_ask_closed",
  row: AskRow,
  fields: Record<string, string | number | boolean> = {},
): void =>
  log("info", event, { askId: row.ask_id, kind: cardKind(row.kind, () => JSON.parse(row.detail)), source: cardSource(row), ...fields });

const failedCards = new Set<string>();

/** A card that never reached the user, or whose answer its task can no longer open. The asking side tries the same card again: one line. */
const logFailedCard = (args: unknown, origin: string, code: string): void => {
  const asked = (args ?? {}) as Partial<Record<"askId" | "kind" | "threadId" | "turnAttempt" | "detail", unknown>>;
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const askId = /^[\w-]{1,64}$/u.test(text(asked.askId)) ? text(asked.askId) : "other";
  if (failedCards.has(askId)) return;
  if (failedCards.size >= 200) failedCards.clear();
  if (askId !== "other") failedCards.add(askId);
  log("info", "user_ask_failed", {
    askId,
    kind: cardKind(asked.kind, () => asked.detail),
    source: cardSource({ origin_device_id: origin, thread_id: text(asked.threadId), turn_attempt: text(asked.turnAttempt) }),
    code,
  });
};

const orLogFailedCard = <T>(args: unknown, origin: string, open: () => T): T => {
  try {
    return open();
  } catch (error) {
    logFailedCard(args, origin, error instanceof RpcError ? error.code : "INTERNAL");
    throw error;
  }
};

const requireAccountCaller = (caller: OwnerCaller | null): OwnerCaller => {
  if (!caller) {
    throw new RpcError("FORBIDDEN", "Sign in with an account to use this.");
  }
  return caller;
};

const parseDetail = (row: AskRow): UserAskDetail => {
  const stored = JSON.parse(row.detail) as UserAskDetail;
  if (stored.kind !== "question") return stored;
  const card = stored.card ? normalizeActionCard(stored.card, 0) : null;
  return {
    kind: "question",
    questions: normalizeUserAskQuestions(stored),
    ...(stored.computerBound === true ? { computerBound: true as const } : {}),
    ...(card ? { card } : {}),
  };
};

const legacyChoiceResponses = (
  row: AnswerRow,
  detail: UserAskDetail | null,
): readonly UserAskQuestionResponse[] => {
  const questionId =
    detail?.kind === "question" ? (detail.questions[0]?.id ?? "q1") : "q1";
  if (row.answer_text) {
    return [{ questionId, kind: "text", text: row.answer_text }];
  }
  return row.choice_id
    ? [{ questionId, kind: "option", choiceId: row.choice_id }]
    : [{ questionId, kind: "skipped" }];
};

const rowToAsk = (row: AskRow): UserAsk => ({
  schemaVersion: USER_ASK_SCHEMA_VERSION,
  askId: row.ask_id,
  kind: row.kind as UserAskKind,
  conversationId: row.conversation_id,
  threadId: row.thread_id,
  toolCallId: row.tool_call_id,
  ...(row.agent_label ? { agentLabel: row.agent_label } : {}),
  originDeviceId: row.origin_device_id,
  revision: row.revision,
  state: row.state as UserAskState,
  tier: userAskTierOf(row.urgency),
  blocking: row.blocking === 1,
  ...(row.deadline_at === null ? {} : { deadlineAt: row.deadline_at }),
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  detail: parseDetail(row),
  ...(row.recipient_key
    ? { recipientKey: JSON.parse(row.recipient_key) as UserAskRecipientKey }
    : {}),
});

const summaryOf = (row: AskRow): UserAskSummary => toUserAskSummary(rowToAsk(row));

const wireAsk = (row: AskRow) => {
  const level = USER_ASK_LEGACY_LEVEL[userAskTierOf(row.urgency)];
  return { ...rowToAsk(row), urgency: level, escalationLevel: level };
};

const readRow = (db: OwnerDbReader, askId: string): AskRow | null =>
  db.one<AskRow>("SELECT * FROM user_asks WHERE ask_id = ?", askId);

const readAnswer = (db: OwnerDbReader, askId: string): StoredAnswer | null => {
  const row = db.one<AnswerRow>(
    "SELECT * FROM user_ask_answers WHERE ask_id = ?",
    askId,
  );
  if (!row) return null;
  const askRow = row.answer_kind === "fields" ? null : readRow(db, askId);
  const revision = row.answer_revision ?? 1;
  const answeredOnDeviceId = row.answered_on_device_id
    ? { answeredOnDeviceId: row.answered_on_device_id }
    : {};
  const answer: UserAskAnswer =
    row.answer_kind === "fields"
      ? {
          askId: row.ask_id,
          revision,
          kind: "fields",
          fields: row.fields
            ? (JSON.parse(row.fields) as readonly UserAskAnswerFieldValue[])
            : [],
          ...(row.remember === 0 || row.remember === 1
            ? { remember: row.remember === 1 }
            : {}),
          ...(row.answer_text ? { note: row.answer_text } : {}),
          ...answeredOnDeviceId,
        }
      : {
          askId: row.ask_id,
          revision,
          kind: "questions",
          responses: row.responses
            ? (JSON.parse(row.responses) as readonly UserAskQuestionResponse[])
            : legacyChoiceResponses(row, askRow ? parseDetail(askRow) : null),
          ...answeredOnDeviceId,
        };
  return { answer, late: row.late === 1, answeredAt: row.answered_at };
};

export const listOpenUserAsks = (db: OwnerDbReader): UserAsk[] =>
  db
    .all<AskRow>(
      `SELECT * FROM user_asks WHERE state = 'pending'
       ORDER BY urgency DESC, created_at ASC LIMIT ?`,
      MAX_OPEN_ASKS,
    )
    .map(wireAsk);

const openAsks = (db: OwnerDbReader): AskRow[] =>
  db.all<AskRow>(
    `SELECT * FROM user_asks WHERE state = 'pending'
     ORDER BY urgency DESC, created_at ASC LIMIT ?`,
    MAX_OPEN_ASKS,
  );

const resolvedAsks = (db: OwnerDbReader, now: number): AskRow[] =>
  db.all<AskRow>(
    `SELECT * FROM user_asks WHERE state NOT IN ('pending', 'defaulted') AND updated_at >= ?
     ORDER BY updated_at DESC LIMIT ?`,
    now - RESOLVED_WINDOW_MS,
    MAX_RESOLVED,
  );

const optionParser = object({
  id: string({ min: 1, max: 64 }),
  label: string({ min: 1, max: 240 }),
  hint: optional(string({ max: 240 })),
});

const fieldParser = object({
  id: string({ min: 1, max: 64 }),
  label: string({ min: 1, max: 240 }),
  type: literal(...USER_ASK_FIELD_TYPES),
  sensitive: boolean(),
  placeholder: optional(string({ max: 240 })),
  hint: optional(string({ max: 240 })),
  optional: optional(boolean()),
  choices: optional(array(optionParser, { max: USER_ASK_MAX_OPTIONS })),
});

const questionParser = object({
  id: string({ min: 1, max: 64 }),
  question: string({ min: 1, max: 2_000 }),
  detail: optional(string({ max: 4_000 })),
  options: array(optionParser, { max: USER_ASK_MAX_OPTIONS }),
  defaultChoiceId: optional(string({ max: 64 })),
});

const questionDetailParser = object({
  kind: literal("question"),
  questions: array(questionParser, { max: USER_ASK_MAX_QUESTIONS }),
  computerBound: optional(boolean()),
  card: optional(json({ maxBytes: 28 * 1024 })),
});

const legacyQuestionDetailParser = object({
  kind: literal("question"),
  question: string({ min: 1, max: 2_000 }),
  detail: optional(string({ max: 4_000 })),
  options: array(optionParser, { max: USER_ASK_MAX_OPTIONS + 1 }),
  defaultChoiceId: optional(string({ max: 64 })),
});

const parseQuestionDetail = (raw: unknown) => {
  if (raw && typeof raw === "object" && "questions" in raw) {
    return questionDetailParser(raw, "detail");
  }
  return {
    kind: "question" as const,
    questions: normalizeUserAskQuestions(legacyQuestionDetailParser(raw, "detail")),
  };
};

const secureInputDetailParser = object({
  kind: literal("secure_input"),
  purpose: string({ min: 1, max: 2_000 }),
  detail: optional(string({ max: 4_000 })),
  fields: array(fieldParser, { max: USER_ASK_MAX_FIELDS }),
  save: optional(
    object({
      service: string({ max: 240 }),
      account: optional(string({ max: 240 })),
      label: string({ max: 240 }),
      replacing: optional(boolean()),
      usingSaved: optional(boolean()),
    }),
  ),
  computerBound: optional(boolean()),
});

const base64UrlChars = (bytes: number) => Math.ceil((bytes * 4) / 3);

const recipientKeyParser = object({
  algorithm: literal(USER_ASK_SEAL_ALGORITHM),
  keyId: string({ min: 1, max: 128 }),
  publicKey: string({ min: 1, max: 256 }),
  hybridPublicKey: optional(
    string({
      min: base64UrlChars(USER_ASK_HYBRID_PUBLIC_KEY_BYTES),
      max: base64UrlChars(USER_ASK_HYBRID_PUBLIC_KEY_BYTES),
    }),
  ),
});

const classicalSealedParser = object({
  algorithm: literal(USER_ASK_SEAL_ALGORITHM),
  keyId: string({ min: 1, max: 128 }),
  clientPublicKey: string({ min: 1, max: 256 }),
  iv: string({ min: 1, max: 128 }),
  ciphertext: string({ min: 1, max: MAX_SEALED_CIPHERTEXT }),
});

const hybridSealedParser = object({
  algorithm: literal(USER_ASK_HYBRID_SEAL_ALGORITHM),
  keyId: string({ min: 1, max: 128 }),
  encapsulation: string({
    min: base64UrlChars(USER_ASK_HYBRID_ENCAPSULATION_BYTES),
    max: base64UrlChars(USER_ASK_HYBRID_ENCAPSULATION_BYTES),
  }),
  iv: string({ min: 1, max: 128 }),
  ciphertext: string({ min: 1, max: MAX_SEALED_CIPHERTEXT }),
});

const sealedParser: Parser<UserAskSealedValue> = (value, path = "") =>
  (value as { algorithm?: unknown } | null)?.algorithm === USER_ASK_HYBRID_SEAL_ALGORITHM
    ? hybridSealedParser(value, path)
    : classicalSealedParser(value, path);

const registerParser = object({
  askId: string({ min: 1, max: 128 }),
  kind: literal(...USER_ASK_KINDS),
  conversationId: string({ min: 1, max: 128 }),
  threadId: string({ min: 1, max: 128 }),
  toolCallId: string({ min: 1, max: 160 }),
  agentLabel: optional(string({ max: 96 })),
  originDeviceId: string({ min: 1, max: 256 }),
  urgency: optional(number({ int: true, min: 1, max: 4 })),
  blocking: optional(boolean()),
  timeoutMs: optional(number({ int: true, min: 0, max: USER_ASK_BLOCKING_TTL_MS })),
  localMinuteOfDay: optional(number({ int: true, min: 0, max: MINUTES_PER_DAY - 1 })),
  present: optional(boolean()),
  detail: json({ maxBytes: 32 * 1024 }),
  recipientKey: optional(recipientKeyParser),
});

const answerFieldParser: Parser<UserAskAnswerFieldValue> = (value, path = "") => {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "sealed") {
    return object({
      fieldId: string({ min: 1, max: 64 }),
      kind: literal("sealed"),
      sealed: sealedParser,
    })(value, path);
  }
  return object({
    fieldId: string({ min: 1, max: 64 }),
    kind: literal("plain"),
    value: string({ max: MAX_PLAIN_VALUE }),
  })(value, path);
};

const responseParser: Parser<UserAskQuestionResponse> = (value, path = "") => {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "option") {
    return object({
      questionId: string({ min: 1, max: 64 }),
      kind: literal("option"),
      choiceId: string({ min: 1, max: 64 }),
    })(value, path);
  }
  if (kind === "text") {
    return object({
      questionId: string({ min: 1, max: 64 }),
      kind: literal("text"),
      text: string({ max: USER_ASK_MAX_RESPONSE_TEXT }),
    })(value, path);
  }
  return object({
    questionId: string({ min: 1, max: 64 }),
    kind: literal(...USER_ASK_RESPONSE_KINDS),
  })(value, path) as UserAskQuestionResponse;
};

const answerParser: Parser<UserAskAnswer> = (value, path = "") => {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "fields") {
    return object({
      askId: string({ min: 1, max: 128 }),
      revision: number({ int: true, min: 1 }),
      kind: literal("fields"),
      fields: array(answerFieldParser, { max: USER_ASK_MAX_FIELDS }),
      remember: optional(boolean()),
      note: optional(string({ max: USER_ASK_MAX_NOTE * 4 })),
      answeredOnDeviceId: optional(string({ max: 256 })),
    })(value, path);
  }
  return object({
    askId: string({ min: 1, max: 128 }),
    revision: number({ int: true, min: 1 }),
    kind: literal("questions"),
    responses: array(responseParser, { max: USER_ASK_MAX_QUESTIONS }),
    answeredOnDeviceId: optional(string({ max: 256 })),
  })(value, path);
};

const escalateParser = object({
  level: optional(number({ int: true, min: 1, max: 4 })),
  away: optional(boolean()),
  deviceId: optional(string({ max: 256 })),
  localMinuteOfDay: optional(number({ int: true, min: 0, max: MINUTES_PER_DAY - 1 })),
});

const uniqueIds = (ids: readonly string[], what: string): void => {
  if (new Set(ids).size !== ids.length) {
    throw new RpcError("BAD_REQUEST", `Duplicate ${what} id.`);
  }
};

const validateDetail = (
  kind: UserAskKind,
  raw: unknown,
  recipientKey: UserAskRecipientKey | undefined,
): UserAskDetail => {
  if (kind === "question") {
    const parsed = parseQuestionDetail(raw);
    const { card: rawCard, ...plain } = parsed as typeof parsed & { card?: unknown };
    const card = rawCard === undefined ? null : normalizeActionCard(rawCard);
    if (rawCard !== undefined && !card) throw new RpcError("BAD_REQUEST", "That card is not one Stella can show.");
    const detail = card ? { ...plain, card } : plain;
    if (detail.questions.length === 0) {
      throw new RpcError("BAD_REQUEST", "A question ask needs at least one question.");
    }
    uniqueIds(
      detail.questions.map((question) => question.id),
      "question",
    );
    for (const question of detail.questions) {
      if (
        question.options.length < USER_ASK_MIN_OPTIONS ||
        question.options.length > USER_ASK_MAX_OPTIONS
      ) {
        throw new RpcError(
          "BAD_REQUEST",
          `A question needs between ${USER_ASK_MIN_OPTIONS} and ${USER_ASK_MAX_OPTIONS} options.`,
        );
      }
      uniqueIds(
        question.options.map((option) => option.id),
        "option",
      );
      if (
        question.defaultChoiceId !== undefined &&
        !question.options.some((option) => option.id === question.defaultChoiceId)
      ) {
        throw new RpcError("BAD_REQUEST", "defaultChoiceId is not one of the options.");
      }
    }
    return detail as UserAskDetail;
  }
  const detail = secureInputDetailParser(raw, "detail");
  if (detail.fields.length === 0) {
    throw new RpcError("BAD_REQUEST", "A secure input needs at least one field.");
  }
  uniqueIds(
    detail.fields.map((field) => field.id),
    "field",
  );
  for (const field of detail.fields) {
    if (field.type === "choice" && (field.choices ?? []).length === 0) {
      throw new RpcError("BAD_REQUEST", "A choice field needs choices.");
    }
    if (field.sensitive && !recipientKey) {
      throw new RpcError(
        "BAD_REQUEST",
        "A sensitive field needs the asking device's recipientKey.",
      );
    }
  }
  return detail as UserAskDetail;
};

const fieldsOf = (detail: UserAskDetail): readonly UserAskField[] =>
  detail.kind === "secure_input" ? detail.fields : [];

const sealedMatchesAsk = (
  sealed: UserAskSealedValue,
  recipientKey: UserAskRecipientKey | undefined,
): boolean =>
  recipientKey !== undefined &&
  sealed.keyId === recipientKey.keyId &&
  (sealed.algorithm === USER_ASK_HYBRID_SEAL_ALGORITHM
    ? recipientKey.hybridPublicKey !== undefined
    : sealed.algorithm === recipientKey.algorithm);

const validateAnswer = (
  ask: UserAsk,
  answer: UserAskAnswer,
): readonly UserAskQuestionResponse[] | null => {
  if (answer.kind === "questions") {
    try {
      return validateUserAskResponses(ask.detail, answer.responses);
    } catch (error) {
      throw new RpcError("BAD_REQUEST", (error as Error).message);
    }
  }
  if (ask.detail.kind !== "secure_input") {
    throw new RpcError("BAD_REQUEST", "This ask needs a choice, not field values.");
  }
  const fields = fieldsOf(ask.detail);
  const byId = new Map(fields.map((field) => [field.id, field]));
  const seen = new Set<string>();
  for (const value of answer.fields) {
    const field = byId.get(value.fieldId);
    if (!field) {
      throw new RpcError("BAD_REQUEST", "That field is not part of this ask.");
    }
    if (seen.has(value.fieldId)) {
      throw new RpcError("BAD_REQUEST", "That field was answered twice.");
    }
    seen.add(value.fieldId);
    if (value.kind === "sealed") {
      if (!sealedMatchesAsk(value.sealed, ask.recipientKey)) {
        throw new RpcError(
          "BAD_REQUEST",
          "That sealed value was not sealed for this ask's key.",
        );
      }
      continue;
    }
    if (field.sensitive || (isCloudOrigin(ask.originDeviceId) && field.type === "secret")) {
      throw new RpcError(
        "BAD_REQUEST",
        "A sensitive value must be sealed for the asking device.",
      );
    }
    if (field.type === "choice") {
      const choices = field.choices ?? [];
      if (!choices.some((choice) => choice.id === value.value)) {
        throw new RpcError("BAD_REQUEST", "That value is not one of the field's choices.");
      }
    }
  }
  for (const field of fields) {
    if (!field.optional && !seen.has(field.id)) {
      throw new RpcError("BAD_REQUEST", `${field.label} is required.`);
    }
  }
  return null;
};

const pushCopy = (row: AskRow): { title: string; body: string } => {
  const detail = parseDetail(row);
  const who = row.agent_label ? `${row.agent_label} needs you` : "Stella needs you";
  const questions = detail.kind === "question" ? detail.questions.length : 0;
  const text =
    questions > 1
      ? `${userAskTitleOf(detail)} (+${questions - 1} more)`
      : userAskTitleOf(detail);
  return { title: who, body: text.slice(0, 240) };
};

const newReplySecret = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(REPLY_SECRET_BYTES));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const replyAccess = async (
  ctx: OwnerContext,
  row: AskRow,
): Promise<{ replyUrl: string; replyToken: string } | null> => {
  const origin = (ctx.env?.CLOUD_BUILDER_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  if (!row.reply_secret || !origin.startsWith("https://")) return null;
  const routeSignature = await signUserAskReplyRoute(ctx.env, ctx.ownerId).catch(() => null);
  if (!routeSignature) return null;
  return {
    replyUrl: `${origin}/api/user-asks/${encodeURIComponent(row.ask_id)}/reply`,
    replyToken: formatUserAskReplyToken({
      ownerId: ctx.ownerId,
      routeSignature,
      secret: row.reply_secret,
    }),
  };
};

const notificationPlatform = (token: LivePushToken): UserAskNotificationPlatform =>
  token.platform === "android" ? "android" : "ios";

const pushedBefore = (db: OwnerDbReader, askId: string): boolean =>
  db.one<{ n: number }>(
    "SELECT 1 AS n FROM user_ask_pushes WHERE ask_id = ? LIMIT 1",
    askId,
  ) !== null;

const otherAskPushedRecently = (ctx: OwnerContext, askId: string): boolean =>
  (ctx.db.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_ask_pushes WHERE ask_id != ? AND sent_at >= ?",
    askId,
    ctx.now - COALESCE_WINDOW_MS,
  )?.n ?? 0) > 0;

const parseStoredNotifications = (
  text: string,
): { notifications?: unknown; ceiling?: unknown } | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as { notifications?: unknown; ceiling?: unknown }) : null;
  } catch {
    return null;
  }
};

export const readAskNotifications = (db: OwnerDbReader): boolean => {
  const row = db.one<{ policy: string }>("SELECT policy FROM user_ask_policy WHERE id = 1");
  if (!row) return true;
  const stored = parseStoredNotifications(row.policy);
  if (typeof stored?.notifications === "boolean") return stored.notifications;
  return !(typeof stored?.ceiling === "number" && stored.ceiling < 2);
};

const writeAskNotifications = (ctx: OwnerContext, enabled: boolean): boolean => {
  ctx.db.run(
    `INSERT INTO user_ask_policy (id, policy, updated_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`,
    JSON.stringify({ notifications: enabled }),
    ctx.now,
  );
  return enabled;
};

const notificationsParser = object({ enabled: boolean() });

const pushesInWindow = (ctx: OwnerContext): number =>
  ctx.db.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_ask_pushes WHERE sent_at >= ?",
    ctx.now - PUSH_WINDOW_MS,
  )?.n ?? 0;

const recordPush = (ctx: OwnerContext, row: AskRow, tier: UserAskTier): void => {
  ctx.db.run(
    "INSERT INTO user_ask_pushes (push_id, ask_id, level, sent_at) VALUES (?, ?, ?, ?)",
    crypto.randomUUID(),
    row.ask_id,
    USER_ASK_LEGACY_LEVEL[tier],
    ctx.now,
  );
};

type PushOutcome = "sent" | "no_push_target" | "send_failed" | "held_cap" | "notifications_off" | "computer_bound";

type PushReason = "open" | "away" | "repeat";

/**
 * Normal: a quiet push (no sound, iOS "active", or "passive" when another ask was just pushed).
 * Urgent: sound, iOS Time Sensitive (passes Focus when the user allows it), Android's channel
 * that may pass Do Not Disturb.
 */
export const userAskPushMessages = (args: {
  row: AskRow;
  tier: UserAskTier;
  tokens: readonly LivePushToken[];
  reply: { replyUrl: string; replyToken: string } | null;
  coalesce: boolean;
}): Record<string, unknown>[] => {
  const { row, tier, tokens, reply } = args;
  const detail = parseDetail(row);
  const copy = pushCopy(row);
  const base: UserAskPushPayload = {
    kind: USER_ASK_PUSH_KIND,
    askId: row.ask_id,
    conversationId: row.conversation_id,
    tier,
    level: USER_ASK_LEGACY_LEVEL[tier],
  };
  const urgent = tier === "urgent";
  const quiet = !urgent;
  const collapse = `${USER_ASK_PUSH_CATEGORY}:${row.ask_id}`;
  const channelId = urgent ? ANDROID_URGENT_CHANNEL : ANDROID_CHANNEL;
  const interruptionLevel = urgent
    ? "time-sensitive"
    : args.coalesce
      ? "passive"
      : "active";
  const common = { priority: "high", ttl: 60 * 60 };
  return tokens.map((token) => {
    const platform = notificationPlatform(token);
    const plan = userAskNotificationPlan(detail, platform);
    const actionable =
      reply !== null || plan.actions.every((action) => action.foreground === true);
    const body = plan.bodySuffix
      ? `${copy.body}\n${plan.bodySuffix}`.slice(0, 600)
      : copy.body;
    const rich: UserAskActionablePushData = {
      ...base,
      ...(actionable ? { actions: plan.actions } : {}),
      ...(actionable && reply ? reply : {}),
      ...(quiet ? { quiet: true } : {}),
    };
    if (
      platform === "android" &&
      token.capabilities.includes(USER_ASK_PUSH_CAPABILITY)
    ) {
      return {
        to: token.token,
        ...common,
        data: { ...rich, alertTitle: copy.title, alertBody: body, channelId },
        tag: collapse,
      };
    }
    if (platform === "android") {
      return {
        to: token.token,
        ...common,
        title: copy.title,
        body: copy.body,
        data: base,
        categoryId: USER_ASK_PUSH_CATEGORY,
        channelId,
        tag: collapse,
        collapseId: collapse,
        ...(urgent ? { sound: "default" } : {}),
      };
    }
    return {
      to: token.token,
      ...common,
      title: copy.title,
      body,
      data: rich,
      categoryId: USER_ASK_PUSH_CATEGORY,
      mutableContent: true,
      threadId: USER_ASK_NOTIFICATION_THREAD,
      collapseId: collapse,
      interruptionLevel,
      ...(urgent ? { sound: "default" } : {}),
    };
  });
};

const sendAskPush = async (
  ctx: OwnerContext,
  row: AskRow,
  tier: UserAskTier,
): Promise<PushOutcome> => {
  const tokens = livePushTokens(ctx);
  if (tokens.length === 0 || !expoPushEnabled(ctx.env)) return "no_push_target";
  const messages = userAskPushMessages({
    row,
    tier,
    tokens,
    reply: await replyAccess(ctx, row),
    coalesce: otherAskPushedRecently(ctx, row.ask_id),
  });
  const { delivered } = await sendPushTickets(ctx, tokens, messages);
  if (!delivered) return "send_failed";
  recordPush(ctx, row, tier);
  return "sent";
};

const pushAsk = async (
  ctx: OwnerContext,
  row: AskRow,
  reason: PushReason,
  repeat = 0,
): Promise<PushOutcome> => {
  const tier = userAskTierOf(row.urgency);
  // A computer-bound card needs hands at the computer that asked: it stays on that screen, never on a phone.
  const outcome: PushOutcome = userAskComputerBound(parseDetail(row))
    ? "computer_bound"
    : !readAskNotifications(ctx.db)
    ? "notifications_off"
    : pushesInWindow(ctx) >= PUSH_BUDGET_PER_HOUR
      ? "held_cap"
      : await sendAskPush(ctx, row, tier);
  log(outcome === "send_failed" ? "error" : "info", "user_ask_push", {
    askId: row.ask_id,
    tier,
    reason,
    outcome,
    ...(reason === "repeat" ? { repeat } : {}),
  });
  if (
    tier === "urgent" &&
    outcome !== "no_push_target" &&
    outcome !== "notifications_off" &&
    outcome !== "computer_bound" &&
    repeat < URGENT_REPEAT_DELAYS_MS.length
  ) {
    ctx.jobs.schedule(
      USER_ASKS_REPEAT_JOB,
      ctx.now + URGENT_REPEAT_DELAYS_MS[repeat]!,
      { askId: row.ask_id, repeat: repeat + 1 },
      { id: repeatJobId(row.ask_id) },
    );
  }
  return outcome;
};

const closeAsk = (
  ctx: OwnerContext,
  row: AskRow,
  state: UserAskState,
  how: { outcome: "answered" | "declined" | "expired" | "withdrawn" | UserAskState; decision?: string; by?: "desktop" },
  reason?: string,
): AskRow => {
  // A card its own default settled is closed already; only an answer that still comes counts again.
  if (row.state === "pending" || state === "answered_late") {
    logCard("user_ask_closed", row, { ...how, ...(state === "answered_late" ? { late: true } : {}), openMs: ctx.now - row.created_at });
  }
  ctx.db.run(
    `UPDATE user_asks SET state = ?, revision = revision + 1, next_escalation_at = NULL,
       updated_at = ?, close_reason = ? WHERE ask_id = ?`,
    state,
    ctx.now,
    reason || null,
    row.ask_id,
  );
  ctx.jobs.cancel(defaultJobId(row.ask_id));
  ctx.jobs.cancel(expireJobId(row.ask_id));
  ctx.jobs.cancel(repeatJobId(row.ask_id));
  ctx.jobs.cancel(cloudEscalateJobId(row.ask_id));
  ctx.jobs.cancel(announceJobId(row.ask_id));
  return readRow(ctx.db, row.ask_id)!;
};

const markTaskAsk = (db: Pick<OwnerContext["db"], "run">, row: AskRow, prefix: string): void => {
  const attempt = (row.turn_attempt ?? "").replace(/^pi(?:-later|-told)?:/u, "");
  db.run("UPDATE user_asks SET turn_attempt = ? WHERE ask_id = ?", `${prefix}${attempt}`, row.ask_id);
};

/** The user (or time) closed a task's card: a message follows unless the call that waits for it reads it first. */
const tellTaskLater = (ctx: OwnerContext, row: AskRow): void => {
  const state = taskAskState(row);
  if (state !== "live" && state !== "later") return;
  ctx.jobs.schedule(
    USER_ASKS_DELIVER_LATE_JOB,
    ctx.now + (state === "live" ? TASK_ASK_READ_GRACE_MS : 0),
    { askId: row.ask_id },
    { id: deliverLateJobId(row.ask_id) },
  );
};

const taskHasIt = (ctx: OwnerContext, row: AskRow): void => {
  const state = taskAskState(row);
  if (state !== "live" && state !== "later") return;
  markTaskAsk(ctx.db, row, TASK_ASK_TOLD);
  ctx.jobs.cancel(deliverLateJobId(row.ask_id));
};

const withdrawTaskAsk = (ctx: OwnerContext, row: AskRow): void => {
  closeAsk(ctx, row, "canceled", { outcome: "withdrawn" }, USER_ASK_TASK_STOPPED_REASON);
  markTaskAsk(ctx.db, row, TASK_ASK_TOLD);
};

const scheduleSweep = (ctx: OwnerContext): void => {
  ctx.jobs.schedule(USER_ASKS_SWEEP_JOB, ctx.now + SWEEP_INTERVAL_MS, null, {
    id: USER_ASKS_SWEEP_JOB,
  });
};

type RegisterArgs = ReturnType<typeof registerParser>;

const askView = (row: AskRow) => ({
  ...wireAsk(row),
  title: summaryOf(row).title,
});

const resolvedView = (db: OwnerDbReader, row: AskRow) => {
  const stored = readAnswer(db, row.ask_id);
  return {
    ...askView(row),
    ...(stored
      ? {
          answer: stored.answer,
          late: stored.late,
          answeredAt: stored.answeredAt,
        }
      : {}),
  };
};

const registerAsk = (
  ctx: OwnerContext,
  args: RegisterArgs,
  turnAttempt: string | null = null,
) => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "userAsks.register",
    { count: 60, windowMs: 60_000 },
    "Too many questions at once. Please wait a moment.",
  );
  const existing = readRow(ctx.db, args.askId);
  if (existing) {
    if (existing.tool_call_id !== args.toolCallId) {
      throw new RpcError("CONFLICT", "That ask id is already in use.");
    }
    return { ask: askView(existing), created: false };
  }
  const byToolCall = ctx.db.one<AskRow>(
    "SELECT * FROM user_asks WHERE tool_call_id = ?",
    args.toolCallId,
  );
  if (byToolCall) {
    throw new RpcError("CONFLICT", "That tool call already registered an ask.");
  }
  const open = ctx.db.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_asks WHERE state = 'pending'",
  )?.n ?? 0;
  if (open >= MAX_OPEN_ASKS) {
    throw new RpcError(
      "RATE_LIMITED",
      "Too many questions are already waiting for you.",
    );
  }
  const detail = validateDetail(args.kind, args.detail, args.recipientKey);
  const blocking = args.blocking ?? false;
  const timeout = clampUserAskTimeoutMs(args.timeoutMs);
  const tier = userAskTierFor(args.kind, blocking);
  const hasDefault = !blocking && userAskHasDefaults(detail);
  const deadlineAt = ctx.now + timeout;
  const expiresAt = ctx.now + userAskTtlMs(args.kind);
  ctx.db.run(
    `INSERT INTO user_asks
       (ask_id, kind, conversation_id, thread_id, tool_call_id, agent_label, origin_device_id,
        state, urgency, escalation_level, blocking, deadline_at, expires_at, revision,
        next_escalation_at, local_offset_minutes, detail, recipient_key, reply_secret,
        turn_attempt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
    args.askId,
    args.kind,
    args.conversationId,
    args.threadId,
    args.toolCallId,
    args.agentLabel ?? null,
    args.originDeviceId,
    USER_ASK_LEGACY_LEVEL[tier],
    USER_ASK_LEGACY_LEVEL[tier],
    blocking ? 1 : 0,
    deadlineAt,
    expiresAt,
    JSON.stringify(detail),
    args.recipientKey ? JSON.stringify(args.recipientKey) : null,
    newReplySecret(),
    turnAttempt,
    ctx.now,
    ctx.now,
  );
  const present = args.present === true && !isCloudOrigin(args.originDeviceId);
  ctx.jobs.schedule(
    USER_ASKS_ANNOUNCE_JOB,
    present ? ctx.now + PRESENT_GRACE_MS : ctx.now,
    { askId: args.askId },
    { id: announceJobId(args.askId) },
  );
  if (hasDefault) {
    ctx.jobs.schedule(USER_ASKS_DEFAULT_JOB, deadlineAt, { askId: args.askId }, {
      id: defaultJobId(args.askId),
    });
  }
  ctx.jobs.schedule(USER_ASKS_EXPIRE_JOB, expiresAt, { askId: args.askId }, {
    id: expireJobId(args.askId),
  });
  scheduleSweep(ctx);
  const opened = readRow(ctx.db, args.askId)!;
  logCard("user_ask_opened", opened);
  return { ask: askView(opened), created: true };
};

const defaultIsDue = (ctx: OwnerContext, row: AskRow): boolean =>
  row.state === "pending" &&
  row.blocking === 0 &&
  row.deadline_at !== null &&
  row.deadline_at <= ctx.now &&
  userAskHasDefaults(parseDetail(row));

const markDefaulted = (ctx: OwnerContext, row: AskRow): void => {
  logCard("user_ask_closed", row, { outcome: "defaulted", openMs: ctx.now - row.created_at });
  ctx.db.run(
    `UPDATE user_asks SET state = 'defaulted', revision = revision + 1,
       next_escalation_at = NULL, updated_at = ? WHERE ask_id = ? AND state = 'pending'`,
    ctx.now,
    row.ask_id,
  );
  ctx.jobs.cancel(defaultJobId(row.ask_id));
  ctx.jobs.cancel(repeatJobId(row.ask_id));
};

const answerAsk = (ctx: OwnerContext, askId: string, answer: UserAskAnswer) => {
  if (answer.askId !== askId) {
    throw new RpcError("BAD_REQUEST", "The answer is for a different ask.");
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "userAsks.answer",
    { count: 120, windowMs: 60_000 },
    "Too many answers at once. Please wait a moment.",
  );
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  const existing = readAnswer(ctx.db, askId);
  if (existing) {
    return {
      ask: summaryOf(row),
      answer: existing.answer,
      late: existing.late,
      answeredAt: existing.answeredAt,
      accepted: false,
    };
  }
  const state = row.state as UserAskState;
  if (!userAskAcceptsAnswer(state)) {
    throw new RpcError("CONFLICT", "That question was already closed.");
  }
  if (answer.revision !== row.revision) {
    throw new RpcError(
      "CONFLICT",
      "That question changed. Refresh it and answer again.",
    );
  }
  const ask = rowToAsk(row);
  const responses = validateAnswer(ask, answer);
  const late = state === "defaulted" || defaultIsDue(ctx, row);
  ctx.db.run(
    `INSERT INTO user_ask_answers
       (ask_id, answer_kind, choice_id, answer_text, fields, answered_on_device_id, late,
        answered_at, answer_revision, responses, remember)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    askId,
    answer.kind,
    answer.kind === "fields" ? normalizeUserAskNote(answer.note) || null : null,
    answer.kind === "fields" ? JSON.stringify(answer.fields) : null,
    answer.answeredOnDeviceId ?? null,
    late ? 1 : 0,
    ctx.now,
    answer.revision,
    responses ? JSON.stringify(responses) : null,
    answer.kind === "fields" && typeof answer.remember === "boolean"
      ? answer.remember
        ? 1
        : 0
      : null,
  );
  const card = ask.detail.kind === "question" ? ask.detail.card : undefined;
  const picked = responses?.[0];
  const closed = closeAsk(ctx, row, late ? "answered_late" : "answered", {
    outcome: "answered",
    ...(card ? { decision: actionCardOutcomeOf(card, picked?.kind === "option" ? picked.choiceId : undefined, picked?.kind === "text").outcome } : {}),
  });
  if (!late) tellTaskLater(ctx, closed);
  if (isCloudOrigin(row.origin_device_id) && late) {
    ctx.jobs.schedule(USER_ASKS_DELIVER_LATE_JOB, ctx.now, { askId }, {
      id: deliverLateJobId(askId),
    });
  }
  const stored = readAnswer(ctx.db, askId)!;
  return {
    ask: summaryOf(closed),
    answer: stored.answer,
    late: stored.late,
    answeredAt: stored.answeredAt,
    accepted: true,
  };
};

const readAnswerForOriginDevice = (
  ctx: OwnerContext,
  askId: string,
  claimedDeviceId: string,
) => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "userAsks.readAnswer",
    { count: 120, windowMs: 60_000 },
    "Too many answer reads. Please wait a moment.",
  );
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  if (!claimedDeviceId) {
    throw new RpcError(
      "FORBIDDEN",
      "Name the asking computer to read this answer.",
    );
  }
  if (claimedDeviceId !== row.origin_device_id) {
    throw new RpcError(
      "FORBIDDEN",
      "Only the computer that asked can read this answer.",
    );
  }
  const stored = readAnswer(ctx.db, askId);
  if (!stored) {
    if (userAskIsOpen(row.state as UserAskState)) {
      throw new RpcError("NOT_FOUND", "That question has not been answered yet.");
    }
    return {
      state: row.state as UserAskState,
      ...(row.close_reason ? { reason: row.close_reason } : {}),
    };
  }
  return {
    answer: stored.answer,
    state: row.state as UserAskState,
    late: stored.late,
    answeredAt: stored.answeredAt,
  };
};

const ORIGIN_CLOSE_STATES: ReadonlySet<UserAskState> = new Set([
  "answered",
  "answered_late",
  "expired",
]);

const cancelAsk = (
  ctx: OwnerContext,
  askId: string,
  reason: string,
  origin?: { state: unknown; deviceId: string },
) => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "userAsks.cancel",
    { count: 120, windowMs: 60_000 },
    "Too many cancellations at once. Please wait a moment.",
  );
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  if (!userAskIsOpen(row.state as UserAskState)) {
    return { ask: summaryOf(row), canceled: false };
  }
  const byDesktop = origin !== undefined && origin.deviceId !== "" && origin.deviceId === row.origin_device_id;
  const state = byDesktop && ORIGIN_CLOSE_STATES.has(origin.state as UserAskState) ? (origin.state as UserAskState) : "canceled";
  const closed = closeAsk(ctx, row, state, byDesktop ? { outcome: state, by: "desktop" } : { outcome: "declined" }, reason);
  tellTaskLater(ctx, closed);
  return { ask: summaryOf(closed), canceled: true };
};

const priceLimitOf = (detail: UserAskDetail): number | undefined =>
  detail.kind === "question" && detail.card?.type === "payment" ? detail.card.validUntil : undefined;

const fieldIds = (detail: UserAskDetail): string => JSON.stringify(fieldsOf(detail).map((field) => [field.id, field.label, field.type]));

/**
 * The card this task already has with the user for the same thing, asked before its call, workspace or server ended:
 * the new call takes it over, so the user never gets a second one. A login card still open gets the new workspace's
 * key; one already answered to a key that is gone can't be read (`unreadable`). A payment keeps the earlier price limit.
 */
const continueTaskAsk = (
  ctx: OwnerContext,
  args: RegisterArgs,
  turnAttempt: string,
): { ask: ReturnType<typeof askView>; created: false; unreadable?: true } | null => {
  const detail = validateDetail(args.kind, args.detail, args.recipientKey);
  const key = userAskCardKey(detail);
  for (const row of ctx.db.all<AskRow>(
    `SELECT * FROM user_asks WHERE thread_id = ? AND kind = ? AND state != 'defaulted'
       AND (turn_attempt LIKE 'pi:%' OR turn_attempt LIKE 'pi-later:%')
     ORDER BY created_at DESC LIMIT ?`,
    args.threadId,
    args.kind,
    MAX_OPEN_ASKS,
  )) {
    const stored = parseDetail(row);
    if (userAskCardKey(stored) !== key) continue;
    const open = row.state === "pending";
    if (!open && ctx.now - row.updated_at > TASK_ASK_CONTINUE_MS) continue;
    const heldKey = row.recipient_key ? (JSON.parse(row.recipient_key) as UserAskRecipientKey).keyId : undefined;
    const sameKey = heldKey === args.recipientKey?.keyId;
    if (open && !sameKey && fieldIds(stored) !== fieldIds(detail)) {
      withdrawTaskAsk(ctx, row);
      continue;
    }
    if (!open && !sameKey && row.state !== "canceled" && row.state !== "expired") {
      taskHasIt(ctx, row);
      return { ask: askView(row), created: false, unreadable: true };
    }
    const limit = priceLimitOf(detail);
    const sooner = open && limit !== undefined && limit < (priceLimitOf(stored) ?? 0);
    if (open && (!sameKey || sooner)) {
      ctx.db.run(
        "UPDATE user_asks SET recipient_key = ?, detail = ?, revision = revision + 1, updated_at = ? WHERE ask_id = ?",
        args.recipientKey ? JSON.stringify(args.recipientKey) : null,
        sooner && stored.kind === "question" ? JSON.stringify({ ...stored, card: { ...stored.card, validUntil: limit } }) : row.detail,
        ctx.now,
        row.ask_id,
      );
    }
    ctx.db.run("UPDATE user_asks SET turn_attempt = ? WHERE ask_id = ?", turnAttempt, row.ask_id);
    if (row.turn_attempt !== turnAttempt) {
      logCard("user_ask_continued", row, {
        threadId: row.thread_id,
        state: row.state,
        rekeyed: open && !sameKey,
        takenOver: open && taskAskState(row) === "live",
      });
    }
    return { ask: askView(readRow(ctx.db, row.ask_id)!), created: false };
  }
  return null;
};

const turnRegisterParser = object({
  askId: string({ min: 1, max: 128 }),
  kind: literal(...USER_ASK_KINDS),
  conversationId: string({ min: 1, max: 128 }),
  threadId: string({ min: 1, max: 128 }),
  toolCallId: string({ min: 1, max: 160 }),
  agentLabel: optional(string({ max: 96 })),
  urgency: optional(number({ int: true, min: 1, max: 4 })),
  blocking: optional(boolean()),
  timeoutMs: optional(number({ int: true, min: 0, max: USER_ASK_BLOCKING_TTL_MS })),
  detail: json({ maxBytes: 32 * 1024 }),
  recipientKey: optional(recipientKeyParser),
  turnAttempt: optional(string({ min: 1, max: 200 })),
});

const turnAskParser = object({ askId: string({ min: 1, max: 128 }), reader: optional(string({ min: 1, max: 128 })) });
const turnAnswerParser = object({
  askId: string({ min: 1, max: 128 }),
  reader: optional(string({ min: 1, max: 128 })),
  peek: optional(boolean()),
});
const taskAsksParser = object({ threadId: string({ min: 1, max: 128 }) });
const taskWithdrawParser = object({ threadId: string({ min: 1, max: 128 }), callId: string({ min: 1, max: 160 }) });
const turnRetireParser = object({ turnAttempt: string({ min: 1, max: 200 }) });

const turnRetired = (db: OwnerDbReader, turnAttempt: string): boolean =>
  db.one<{ n: number }>(
    "SELECT 1 AS n FROM user_ask_retired_turns WHERE turn_attempt = ?",
    turnAttempt,
  ) !== null;

const registerTurnAsk = (ctx: OwnerContext, args: unknown) => {
  const registered = orLogFailedCard(args, USER_ASK_CLOUD_ORIGIN_DEVICE_ID, () => openTurnAsk(ctx, args));
  if ("unreadable" in registered) logFailedCard(args, USER_ASK_CLOUD_ORIGIN_DEVICE_ID, "ANSWER_UNREADABLE");
  return registered;
};

const openTurnAsk = (ctx: OwnerContext, args: unknown) => {
  const { turnAttempt, ...parsed } = turnRegisterParser(args, "args");
  if (turnAttempt && turnRetired(ctx.db, turnAttempt)) {
    throw new RpcError("CONFLICT", "The task that asked this has already stopped.");
  }
  if (parsed.kind === "secure_input" && !parsed.recipientKey) {
    const detail = secureInputDetailParser(parsed.detail, "detail");
    if (detail.fields.some((field) => field.sensitive || field.type === "secret")) {
      throw new RpcError(
        "BAD_REQUEST",
        "A sensitive field needs the asking task's recipientKey.",
      );
    }
  }
  const asked = { ...parsed, originDeviceId: USER_ASK_CLOUD_ORIGIN_DEVICE_ID };
  if (!turnAttempt?.startsWith(TASK_ASK_LIVE)) return registerAsk(ctx, asked, turnAttempt ?? null);
  const waiting = `${turnAttempt}#${parsed.askId}#${parsed.toolCallId}`;
  const continued = readRow(ctx.db, parsed.askId) ? null : continueTaskAsk(ctx, asked, waiting);
  if (continued) return continued;
  // Some models number their calls anew in every conversation, so another card may already have this call's id.
  const taken = ctx.db.one<{ n: number }>("SELECT 1 AS n FROM user_asks WHERE tool_call_id = ? AND ask_id != ?", parsed.toolCallId, parsed.askId);
  return registerAsk(ctx, taken ? { ...asked, toolCallId: `${parsed.toolCallId}:${parsed.askId}` } : asked, waiting);
};

const turnAskRead = (db: OwnerDbReader, row: AskRow) => {
  const stored = readAnswer(db, row.ask_id);
  return {
    askId: row.ask_id,
    state: row.state as UserAskState,
    revision: row.revision,
    ...(row.deadline_at === null ? {} : { deadlineAt: row.deadline_at }),
    ...(row.close_reason ? { reason: row.close_reason } : {}),
    ...(stored
      ? {
          answer: stored.answer,
          late: stored.late,
          answeredAt: stored.answeredAt,
        }
      : {}),
  };
};

/** Whether a later request of the task took this card over from the one that asks. */
const takenOver = (row: AskRow, reader: string | undefined): boolean =>
  taskAskState(row) !== null && taskAskHolder(row).reader !== "" && taskAskHolder(row).reader !== (reader ?? row.ask_id);

/** What a request reads once another has its card: a question's answer is for both, an approval's or payment's never. */
const readTakenOver = (db: OwnerDbReader, row: AskRow) => {
  const detail = parseDetail(row);
  return detail.kind === "question" && detail.card
    ? { askId: row.ask_id, state: "canceled" as const, revision: row.revision, takenOver: true as const }
    : turnAskRead(db, row);
};

const readTurnAskAnswer = (ctx: OwnerContext, args: unknown) => {
  const { askId, reader, peek } = turnAnswerParser(args, "args");
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  if (peek) return turnAskRead(ctx.db, row);
  if (takenOver(row, reader)) return readTakenOver(ctx.db, row);
  if (!userAskIsOpen(row.state as UserAskState)) taskHasIt(ctx, row);
  return turnAskRead(ctx.db, row);
};

/** The call that waited for this card ends and the card stays: what the user does with it goes to the task as a message. */
const deferTurnAsk = (ctx: OwnerContext, args: unknown) => {
  const { askId, reader } = turnAskParser(args, "args");
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  if (takenOver(row, reader)) return readTakenOver(ctx.db, row);
  if (row.state !== "pending") taskHasIt(ctx, row);
  else if (taskAskState(row) === "live") markTaskAsk(ctx.db, row, TASK_ASK_LATER);
  return turnAskRead(ctx.db, row);
};

/** A task's cards the user still has, or that closed before the task heard. */
const openTaskAsks = (ctx: OwnerContext, args: unknown) => {
  const { threadId } = taskAsksParser(args, "args");
  return {
    asks: ctx.db
      .all<AskRow>(
        `SELECT * FROM user_asks WHERE thread_id = ? AND state != 'defaulted'
           AND (turn_attempt LIKE 'pi:%' OR turn_attempt LIKE 'pi-later:%')
           AND (state = 'pending' OR updated_at > ?)
         ORDER BY created_at DESC LIMIT ?`,
        threadId,
        ctx.now - TASK_ASK_CONTINUE_MS,
        MAX_OPEN_ASKS,
      )
      .map((row) => {
        const detail = parseDetail(row);
        return { askId: row.ask_id, kind: row.kind as UserAskKind, state: row.state as UserAskState, title: userAskTitleOf(detail), key: userAskCardKey(detail) };
      }),
  };
};

/** The call that waited was given up on (its cell ended, or the task was stopped), so its card goes. */
const withdrawTaskAsks = (ctx: OwnerContext, args: unknown) => {
  const { threadId, callId } = taskWithdrawParser(args, "args");
  const rows = ctx.db.all<AskRow>(
    "SELECT * FROM user_asks WHERE thread_id = ? AND state = 'pending' AND turn_attempt LIKE 'pi:%'",
    threadId,
  ).filter((row) => taskAskHolder(row).callId === callId);
  for (const row of rows) withdrawTaskAsk(ctx, row);
  return { canceled: rows.length };
};

// A task that was stopped, failed or handed in its report no longer waits for anyone.
agentChangeHooks.push((db, threadId, now, applied) => {
  const status = applied.threadPatch?.status;
  if (status !== "canceled" && status !== "failed" && !(status === "completed" && taskIsDone(applied.thread?.result_json))) return;
  const open = db.all<AskRow>(
    `SELECT * FROM user_asks
     WHERE thread_id = ? AND state = 'pending' AND (turn_attempt LIKE 'pi:%' OR turn_attempt LIKE 'pi-later:%')`,
    threadId,
  );
  for (const row of open) logCard("user_ask_closed", row, { outcome: "withdrawn", openMs: now - row.created_at });
  db.run(
    `UPDATE user_asks SET state = 'canceled', revision = revision + 1, updated_at = ?, close_reason = ?,
       turn_attempt = '${TASK_ASK_TOLD}' || substr(turn_attempt, instr(turn_attempt, ':') + 1)
     WHERE thread_id = ? AND state = 'pending' AND (turn_attempt LIKE 'pi:%' OR turn_attempt LIKE 'pi-later:%')`,
    now,
    USER_ASK_TASK_STOPPED_REASON,
    threadId,
  );
});

const taskIsDone = (result: unknown): boolean => {
  if (typeof result !== "string") return false;
  try {
    return (JSON.parse(result) as { done?: unknown } | null)?.done === true;
  } catch {
    return false;
  }
};

const resolveTurnAsk = (ctx: OwnerContext, args: unknown) => {
  const { askId, reader } = turnAskParser(args, "args");
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  if (takenOver(row, reader) && !defaultIsDue(ctx, row)) return readTakenOver(ctx.db, row);
  if (!defaultIsDue(ctx, row) || readAnswer(ctx.db, askId)) {
    if (!userAskIsOpen(row.state as UserAskState)) taskHasIt(ctx, row);
    return turnAskRead(ctx.db, row);
  }
  markDefaulted(ctx, row);
  return turnAskRead(ctx.db, readRow(ctx.db, askId)!);
};

const retireTurnAsks = (ctx: OwnerContext, args: unknown) => {
  const { turnAttempt } = turnRetireParser(args, "args");
  ctx.db.run(
    `INSERT INTO user_ask_retired_turns (turn_attempt, retired_at) VALUES (?, ?)
     ON CONFLICT (turn_attempt) DO NOTHING`,
    turnAttempt,
    ctx.now,
  );
  let canceled = 0;
  for (const row of ctx.db.all<AskRow>(
    "SELECT * FROM user_asks WHERE turn_attempt = ? AND state = 'pending'",
    turnAttempt,
  )) {
    closeAsk(ctx, row, "canceled", { outcome: "withdrawn" }, USER_ASK_TASK_STOPPED_REASON);
    canceled += 1;
  }
  scheduleSweep(ctx);
  return { canceled };
};

const cancelTurnAsk = (ctx: OwnerContext, args: unknown) => {
  const { askId, reader } = turnAskParser(args, "args");
  const row = readRow(ctx.db, askId);
  if (!row || takenOver(row, reader)) return { canceled: false };
  if (!userAskIsOpen(row.state as UserAskState)) return { canceled: false };
  closeAsk(ctx, row, "canceled", { outcome: "withdrawn" });
  taskHasIt(ctx, row);
  return { canceled: true };
};

type EscalateArgs = ReturnType<typeof escalateParser>;

type EscalateResult = {
  ask: UserAskSummary;
  level: number;
  pushed: boolean;
  reason?: "closed" | "already_notified" | Exclude<PushOutcome, "sent">;
};

const escalateAsk = async (
  ctx: OwnerContext,
  askId: string,
  args: EscalateArgs,
): Promise<EscalateResult> => {
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "userAsks.escalate",
    { count: 60, windowMs: 60_000 },
    "Too many escalations at once. Please wait a moment.",
  );
  const row = readRow(ctx.db, askId);
  if (!row) throw new RpcError("NOT_FOUND", "That question is no longer available.");
  if (
    args.deviceId !== undefined &&
    args.deviceId !== row.origin_device_id &&
    !isCloudOrigin(row.origin_device_id)
  ) {
    throw new RpcError("FORBIDDEN", "Only the asking computer can escalate this.");
  }
  const level = USER_ASK_LEGACY_LEVEL[userAskTierOf(row.urgency)];
  if (!userAskIsOpen(row.state as UserAskState)) {
    return { ask: summaryOf(row), level, pushed: false, reason: "closed" };
  }
  if (pushedBefore(ctx.db, askId)) {
    return { ask: summaryOf(row), level, pushed: false, reason: "already_notified" };
  }
  ctx.jobs.cancel(announceJobId(askId));
  const outcome = await pushAsk(ctx, row, "away");
  const result = { ask: summaryOf(readRow(ctx.db, askId)!), level, pushed: outcome === "sent" };
  return outcome === "sent" ? result : { ...result, reason: outcome };
};

const askIdOf = (payload: unknown): string | null => {
  const askId = (payload as { askId?: unknown } | null)?.askId;
  return typeof askId === "string" ? askId : null;
};

const repeatUrgentAsk = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const askId = askIdOf(payload);
  if (!askId) return;
  const row = readRow(ctx.db, askId);
  if (!row || row.state !== "pending" || userAskTierOf(row.urgency) !== "urgent") return;
  const step = (payload as { repeat?: unknown }).repeat;
  await pushAsk(ctx, row, "repeat", typeof step === "number" && step > 0 ? step : 1);
};

const retiredCloudEscalation = async (): Promise<void> => {};

const announceAsk = async (ctx: OwnerContext, payload: unknown): Promise<void> => {
  const askId = askIdOf(payload);
  if (!askId) return;
  const row = readRow(ctx.db, askId);
  if (!row || row.state !== "pending") return;
  if (pushedBefore(ctx.db, askId)) return;
  await pushAsk(ctx, row, "open");
};

type ReplyResult = {
  accepted: boolean;
  state: UserAskState;
  label?: string;
};

const replyBodyParser = object({
  token: string({ min: 1, max: 1024 }),
  action: string({ min: 1, max: 64 }),
  text: optional(string({ max: USER_ASK_MAX_RESPONSE_TEXT })),
  deviceId: optional(string({ max: 256 })),
});

const secretsMatch = (expected: string, given: string): boolean => {
  if (expected.length !== given.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ given.charCodeAt(index);
  }
  return difference === 0;
};

const replyFromNotification = (
  ctx: OwnerContext,
  askId: string,
  raw: unknown,
): ReplyResult => {
  const body = replyBodyParser(raw, "body");
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "userAsks.reply",
    { count: 60, windowMs: 60_000 },
    "Too many answers at once. Please wait a moment.",
  );
  const token = parseUserAskReplyToken(body.token);
  const row = readRow(ctx.db, askId);
  if (
    !token ||
    token.ownerId !== ctx.ownerId ||
    !row ||
    !row.reply_secret ||
    !secretsMatch(row.reply_secret, token.secret)
  ) {
    throw new RpcError("FORBIDDEN", "That reply is not valid for this question.");
  }
  const detail = parseDetail(row);
  const mapped = userAskAnswerFromNotificationReply(detail, {
    action: body.action,
    ...(body.text === undefined ? {} : { text: body.text }),
  });
  if (!mapped) {
    throw new RpcError("BAD_REQUEST", "That reply does not fit this question.");
  }
  const deviceId = body.deviceId ? { answeredOnDeviceId: body.deviceId } : {};
  const answer: UserAskAnswer =
    mapped.kind === "questions"
      ? { askId, revision: row.revision, kind: "questions", responses: mapped.responses, ...deviceId }
      : { askId, revision: row.revision, kind: "fields", fields: mapped.fields, ...deviceId };
  const result = answerAsk(ctx, askId, answer);
  return {
    accepted: result.accepted,
    state: result.ask.state,
    ...(result.accepted ? { label: userAskReplyLabel(detail, mapped) } : {}),
  };
};

export const handleUserAskReply = async (
  ctx: OwnerContext,
  input: { askId: string; body: Record<string, unknown> },
): Promise<UserAskRouteResult> => {
  try {
    return { status: 200, body: replyFromNotification(ctx, input.askId, input.body) };
  } catch (caught) {
    if (caught instanceof RpcError) {
      return {
        status: STATUS_BY_CODE[caught.code] ?? 500,
        body: { error: caught.message, code: caught.code },
      };
    }
    throw caught;
  }
};

/** Tells a task what became of its card when no call of its read that. Never carries a value from a login card. */
const tellTask = async (ctx: OwnerContext, row: AskRow): Promise<void> => {
  if (taskAskState(row) === "told") return;
  const detail = parseDetail(row);
  const title = userAskTitleOf(detail);
  const stored = readAnswer(ctx.db, row.ask_id);
  const fetches = row.kind === "secure_input" || (detail.kind === "question" && detail.card !== undefined);
  const tool = row.kind === "secure_input" ? "request_secure_input" : "ask_user";
  const answered = stored !== null && row.state === "answered";
  const lines = answered
    ? fetches
      ? [
          `${PI_LATE_ANSWER_PREFIX} The user answered your card "${title}".`,
          `Call ${tool} again with exactly the same arguments, from \`code\`: it returns their answer without showing them anything.`,
        ]
      : [
          `${PI_LATE_ANSWER_PREFIX} The user answered your question "${title}".`,
          "Carry on from their answer; don't ask it again.",
          JSON.stringify({
            outcome: "answered",
            answers: stored.answer.kind === "questions" ? userAskReadableAnswers(userAskQuestionsOf(detail), stored.answer.responses) : [],
          }),
        ]
    : [
        `${PI_LATE_ANSWER_PREFIX} Your card "${title}" was closed without an answer.`,
        row.state === "expired" ? USER_ASK_EXPIRED_NOTE : userAskDeclinedNote(normalizeUserAskDeclineReason(row.close_reason)),
      ];
  const { ownerGeneration } = await ctx.host.snapshot();
  const latest = readRow(ctx.db, row.ask_id);
  if (!latest || taskAskState(latest) === "told") return;
  try {
    await deliverLateAskAnswer(ctx, {
      askId: row.ask_id,
      ownerGeneration,
      threadId: row.thread_id,
      text: lines.join("\n").slice(0, AGENT_MESSAGE_MAX_CHARS),
    });
  } catch (caught) {
    if (!(caught instanceof RpcError) || caught.code !== "NOT_FOUND") throw caught;
    log("info", "user_ask_late_answer_thread_gone", { askId: row.ask_id, threadId: row.thread_id });
  }
  // An answer the task fetches with the same call stays there for it.
  if (!answered || !fetches) markTaskAsk(ctx.db, row, TASK_ASK_TOLD);
  log("info", "user_ask_task_told", { askId: row.ask_id, threadId: row.thread_id, kind: row.kind, state: row.state });
};

const deliverLateAnswer = async (
  ctx: OwnerContext,
  payload: unknown,
): Promise<void> => {
  const askId = (payload as { askId?: unknown } | null)?.askId;
  if (typeof askId !== "string") return;
  const row = readRow(ctx.db, askId);
  if (row && row.state !== "answered_late" && taskAskState(row)) return await tellTask(ctx, row);
  const stored = row ? readAnswer(ctx.db, askId) : null;
  if (!row || !stored || stored.answer.kind !== "questions") return;
  const detail = parseDetail(row);
  const body = {
    outcome: "answered",
    late: true,
    askId,
    answers: userAskReadableAnswers(userAskQuestionsOf(detail), stored.answer.responses),
  };
  const prompt = [
    `${PI_LATE_ANSWER_PREFIX} A late answer arrived for the ask you already continued past: "${userAskTitleOf(detail)}".`,
    "Adapt if it changes what you were doing, and say so plainly if it is too late to change.",
    JSON.stringify(body),
  ].join("\n");
  const { ownerGeneration } = await ctx.host.snapshot();
  if (row.thread_id !== CLOUD_ORCHESTRATOR_ASK_THREAD_ID) {
    try {
      await deliverLateAskAnswer(ctx, {
        askId,
        ownerGeneration,
        threadId: row.thread_id,
        text: prompt.slice(0, AGENT_MESSAGE_MAX_CHARS),
      });
    } catch (caught) {
      if (!(caught instanceof RpcError) || caught.code !== "NOT_FOUND") throw caught;
      log("info", "user_ask_late_answer_thread_gone", { askId, threadId: row.thread_id });
    }
    return;
  }
  await ctx.host.startAgentMessageTurn({
    ownerGeneration,
    conversationId: row.conversation_id,
    clientMsgId: `ask-late:${askId}`.slice(0, 64),
    prompt,
    userTurn: true,
  });
};

const defaultAsk = (ctx: OwnerContext, payload: unknown): void => {
  const askId = (payload as { askId?: unknown } | null)?.askId;
  if (typeof askId !== "string") return;
  const row = readRow(ctx.db, askId);
  if (!row || row.state !== "pending") return;
  if (row.deadline_at !== null && row.deadline_at > ctx.now) return;
  if (!userAskHasDefaults(parseDetail(row))) return;
  markDefaulted(ctx, row);
};

const expireAsk = (ctx: OwnerContext, payload: unknown): void => {
  const askId = (payload as { askId?: unknown } | null)?.askId;
  if (typeof askId !== "string") return;
  const row = readRow(ctx.db, askId);
  if (!row || !userAskIsOpen(row.state as UserAskState)) return;
  if (row.expires_at > ctx.now) return;
  tellTaskLater(ctx, closeAsk(ctx, row, "expired", { outcome: "expired" }));
};

const sweep = (ctx: OwnerContext): void => {
  for (const row of ctx.db.all<AskRow>(
    "SELECT * FROM user_asks WHERE state IN ('pending', 'defaulted') AND expires_at <= ?",
    ctx.now,
  )) {
    tellTaskLater(ctx, closeAsk(ctx, row, "expired", { outcome: "expired" }));
  }
  for (const { ask_id } of ctx.db.all<{ ask_id: string }>(
    `SELECT ask_id FROM user_asks WHERE state NOT IN ('pending', 'defaulted') AND updated_at < ?`,
    ctx.now - RETENTION_MS,
  )) {
    ctx.db.run("DELETE FROM user_ask_answers WHERE ask_id = ?", ask_id);
    ctx.db.run("DELETE FROM user_ask_pushes WHERE ask_id = ?", ask_id);
    ctx.db.run("DELETE FROM user_asks WHERE ask_id = ?", ask_id);
  }
  ctx.db.run(
    "DELETE FROM user_ask_pushes WHERE sent_at < ?",
    ctx.now - PUSH_RETENTION_MS,
  );
  ctx.db.run(
    "DELETE FROM user_ask_retired_turns WHERE retired_at < ?",
    ctx.now - RETENTION_MS,
  );
  const remaining = ctx.db.one<{ has_any: number }>(
    `SELECT (EXISTS (SELECT 1 FROM user_asks) OR EXISTS (SELECT 1 FROM user_ask_retired_turns)) AS has_any`,
  )?.has_any ?? 0;
  if (remaining > 0) scheduleSweep(ctx);
};

export type UserAskRouteInput = {
  route: string;
  askId: string;
  caller: OwnerCaller;
  body: Record<string, unknown>;
  query?: Record<string, string>;
  deviceIdHeader?: string;
};

export type UserAskRouteResult = { status: number; body: unknown };

const STATUS_BY_CODE: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

const route = async (
  ctx: OwnerContext,
  input: UserAskRouteInput,
): Promise<UserAskRouteResult> => {
  requireAccountCaller(input.caller);
  switch (input.route) {
    case "POST ask":
      return { status: 200, body: orLogFailedCard(input.body, "desktop", () => registerAsk(ctx, registerParser(input.body))) };
    case "GET asks": {
      return {
        status: 200,
        body: {
          schemaVersion: USER_ASK_SCHEMA_VERSION,
          now: ctx.now,
          notifications: readAskNotifications(ctx.db),
          open: openAsks(ctx.db).map(askView),
          resolved: resolvedAsks(ctx.db, ctx.now).map((row) =>
            resolvedView(ctx.db, row),
          ),
        },
      };
    }
    case "GET notifications":
      return { status: 200, body: { enabled: readAskNotifications(ctx.db) } };
    case "PUT notifications": {
      enforceOwnerRateLimit(
        ctx.db,
        ctx.now,
        "userAsks.notifications",
        { count: 60, windowMs: 60_000 },
        "Too many settings changes. Please wait a moment.",
      );
      const { enabled } = notificationsParser(input.body);
      return { status: 200, body: { enabled: writeAskNotifications(ctx, enabled) } };
    }
    case "POST answer":
      return {
        status: 200,
        body: answerAsk(ctx, input.askId, answerParser(input.body)),
      };
    case "GET answer":
      return {
        status: 200,
        body: readAnswerForOriginDevice(
          ctx,
          input.askId,
          (input.query?.deviceId ?? input.deviceIdHeader ?? "").trim().slice(0, 256),
        ),
      };
    case "POST cancel":
      return {
        status: 200,
        body: cancelAsk(ctx, input.askId, normalizeUserAskDeclineReason(input.body.reason), {
          state: input.body.state,
          deviceId: (input.deviceIdHeader ?? "").trim(),
        }),
      };
    case "POST escalate":
      return {
        status: 200,
        body: await escalateAsk(ctx, input.askId, escalateParser(input.body)),
      };
    default:
      return { status: 404, body: { error: "Not found" } };
  }
};

export const handleUserAskRoute = async (
  ctx: OwnerContext,
  input: UserAskRouteInput,
): Promise<UserAskRouteResult> => {
  try {
    return await route(ctx, input);
  } catch (caught) {
    if (caught instanceof RpcError) {
      return {
        status: STATUS_BY_CODE[caught.code] ?? 500,
        body: {
          error: caught.message,
          code: caught.code,
          retryable: caught.retryable,
          ...(caught.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: caught.retryAfterMs }),
        },
      };
    }
    throw caught;
  }
};

export const userAsksDomain = {
  name: "userAsks",
  migrations: [
    USER_ASKS_MIGRATION,
    USER_ASKS_POLICY_TIME_ZONE_MIGRATION,
    USER_ASKS_ANSWER_REVISION_MIGRATION,
    USER_ASKS_QUESTION_RESPONSES_MIGRATION,
    USER_ASKS_REPLY_TOKEN_MIGRATION,
    USER_ASKS_CLOSE_REASON_MIGRATION,
    USER_ASKS_ANSWER_REMEMBER_MIGRATION,
    USER_ASKS_TURN_ATTEMPT_MIGRATION,
  ],
  views: {
    "userAsks.open": {
      parse: empty(),
      key: "askId",
      tables: ["user_asks"],
      read: (ctx) => listOpenUserAsks(ctx.db),
    },
  },
  internal: {
    "userAsks.turnRegister": registerTurnAsk,
    "userAsks.turnAnswer": readTurnAskAnswer,
    "userAsks.turnCancel": cancelTurnAsk,
    "userAsks.turnResolve": resolveTurnAsk,
    "userAsks.turnRetire": retireTurnAsks,
    "userAsks.turnDefer": deferTurnAsk,
    "userAsks.taskOpen": openTaskAsks,
    "userAsks.taskWithdraw": withdrawTaskAsks,
  },
  jobs: {
    [USER_ASKS_DEFAULT_JOB]: { run: defaultAsk, maxAttempts: 5 },
    [USER_ASKS_EXPIRE_JOB]: { run: expireAsk, maxAttempts: 5 },
    [USER_ASKS_REPEAT_JOB]: { run: repeatUrgentAsk, maxAttempts: 3 },
    [USER_ASKS_CLOUD_ESCALATE_JOB]: { run: retiredCloudEscalation, maxAttempts: 1 },
    [USER_ASKS_DELIVER_LATE_JOB]: { run: deliverLateAnswer, maxAttempts: 5 },
    [USER_ASKS_ANNOUNCE_JOB]: { run: announceAsk, maxAttempts: 2 },
    [USER_ASKS_SWEEP_JOB]: { run: (ctx) => sweep(ctx), maxAttempts: 10 },
  },
  purge: (ctx: OwnerContext) => {
    for (const { ask_id } of ctx.db.all<{ ask_id: string }>(
      "SELECT ask_id FROM user_asks",
    )) {
      ctx.jobs.cancel(defaultJobId(ask_id));
      ctx.jobs.cancel(expireJobId(ask_id));
      ctx.jobs.cancel(repeatJobId(ask_id));
      ctx.jobs.cancel(cloudEscalateJobId(ask_id));
      ctx.jobs.cancel(deliverLateJobId(ask_id));
      ctx.jobs.cancel(announceJobId(ask_id));
    }
    ctx.jobs.cancel(USER_ASKS_SWEEP_JOB);
    ctx.db.run("DELETE FROM user_ask_answers");
    ctx.db.run("DELETE FROM user_ask_pushes");
    ctx.db.run("DELETE FROM user_ask_policy");
    ctx.db.run("DELETE FROM user_ask_retired_turns");
    ctx.db.run("DELETE FROM user_asks");
    return { pending: false };
  },
} satisfies OwnerDomain;
