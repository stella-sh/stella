import type { ActionCardRecord } from "@stella/contracts/action-cards";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import {
  clampUserAskTimeoutMs,
  normalizeUserAskDeclineReason,
  normalizeUserAskNote,
  savedValueLabel,
  USER_ASK_EXPIRED_NOTE,
  userAskDeclinedNote,
  userAskDefaultedResolution,
  userAskFieldIsRememberable,
  type SecureInputNotSaved,
  type UserAsk,
  type UserAskAnswer,
  type UserAskDetail,
  type UserAskField,
  type UserAskResolution,
  type UserAskSavedValueNote,
  type UserAskSealedValue,
  type UserAskState,
  type UserAskTakenOver,
  type UserAskWaiting,
  USER_ASK_SECURE_INPUT_TTL_MS,
  USER_ASK_TAKEN_OVER_NOTE,
  USER_ASK_TASK_STOPPED_REASON,
  USER_ASK_WITHDRAWN_NOTE,
  userAskWaitingNote,
} from "@stella/contracts/user-ask";
import type { SavedValueReleaseResult } from "@stella/contracts/saved-values";
import type { CloudBrowserBridge } from "@stella/runtime/kernel/tools/types.js";
import type {
  AskUserRequest,
  SecureInputRequest,
  SecureValueUseRequest,
  ShownCard,
  UserToolsConfig,
} from "@stella/runtime/kernel/tools/user.js";
import {
  useCloudSecureValue,
  type CloudSecureCommandScope,
  type CloudSecureValueStore,
} from "./cloud-secure-values.js";
import {
  createUserAskRecipientKey,
  openUserAskSealedValue,
  type UserAskRecipientSecret,
} from "@stella/contracts/user-ask-seal";

export const CLOUD_USER_ASK_PATH = "/api/cloud/user-ask";

const ANSWER_POLL_MS = 10_000;
const FIRST_POLL_MS = 1_500;
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];
const ANSWER_OUTAGE_MAX_MS = 10 * 60_000;
const RESOLVE_PENDING_POLL_MS = 1_000;

class TransientAskError extends Error {}

const TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export type CloudUserAskHost = {
  handlers: Required<Pick<UserToolsConfig, "askUser" | "requestSecureInput">> &
    Pick<UserToolsConfig, "useSecureValue">;
  cancelOpenAsks: (note: string) => Promise<void>;
  refresh: () => Promise<void>;
};

type Prefill = { opened: Opened; covered: string[]; saved: UserAskSavedValueNote };

type HeldLogin = {
  askId?: string;
  key: UserAskRecipientSecret;
  prefill: Prefill | null;
  title: string;
  startedAt: number;
  expiresAt: number;
  /** The call that showed it has ended; the user still has the card. */
  waiting: boolean;
};

/**
 * The login cards of a task whose cards outlive the call that showed them (UserAskWaiting). The key that opens an
 * answer exists only here, in this process's memory, for as long as the card can be answered.
 */
export type TaskLogins = {
  held: Map<string, HeldLogin>;
  waiting: () => { askId: string; title: string; startedAt: number }[];
};

export const createTaskLogins = (changed: () => void): TaskLogins => {
  const held = new Map<string, HeldLogin>();
  const drop = (): void => {
    for (const [id, login] of held) if (login.expiresAt <= Date.now()) held.delete(id);
  };
  const store: TaskLogins = {
    held,
    waiting: () => {
      drop();
      return [...held.values()].flatMap((login) =>
        login.waiting && login.askId ? [{ askId: login.askId, title: login.title, startedAt: login.startedAt }] : [],
      );
    },
  };
  const set = held.set.bind(held);
  held.set = (id, login) => {
    set(id, login);
    changed();
    return held;
  };
  const remove = held.delete.bind(held);
  held.delete = (id) => {
    const had = remove(id);
    if (had) changed();
    return had;
  };
  return store;
};

/** The same request again: what the model asked for, without anything of the call that carried it. */
const loginId = (request: SecureInputRequest): string =>
  JSON.stringify([request.purpose, request.detail ?? "", request.save ?? {}, request.fields]);

type AnswerRead = {
  askId: string;
  state: UserAskState;
  revision: number;
  deadlineAt?: number;
  reason?: string;
  answer?: UserAskAnswer;
  late?: boolean;
  answeredAt?: number;
  takenOver?: boolean;
};

const sleep = (milliseconds: number): Promise<void> =>
  Effect.runPromise(Effect.sleep(milliseconds));


const answeredResolution = (
  askId: string,
  read: AnswerRead,
): UserAskResolution | null => {
  const answer = read.answer;
  if (!answer) return null;
  const answeredAt = read.answeredAt ?? Date.now();
  if (answer.kind === "questions") {
    return {
      outcome: "answered",
      askId,
      responses: answer.responses,
      answeredAt,
      ...(read.late ? { late: true } : {}),
    };
  }
  const values: Record<string, string> = {};
  for (const field of answer.fields) {
    if (field.kind === "plain") values[field.fieldId] = field.value;
  }
  const userNote = normalizeUserAskNote(answer.note);
  return {
    outcome: "answered",
    askId,
    ...(Object.keys(values).length > 0 ? { values } : {}),
    ...(userNote ? { userNote } : {}),
    answeredAt,
    ...(read.late ? { late: true } : {}),
  };
};

type Opened = {
  values: Record<string, string>;
  handles: Record<string, string>;
  asHandles: string[];
  freshUntil: number;
};

const emptyOpened = (): Opened => ({ values: {}, handles: {}, asHandles: [], freshUntil: 0 });

const releaseFields = (fields: readonly UserAskField[]) =>
  fields.map((field) => ({
    id: field.id,
    label: field.label,
    type: field.type,
    sensitive: field.sensitive,
    ...(field.optional ? { optional: true } : {}),
  }));

const cloudFields = (fields: readonly UserAskField[]): readonly UserAskField[] =>
  fields.map((field) =>
    field.type === "secret" && !field.sensitive ? { ...field, sensitive: true } : field,
  );

export const createCloudUserAskHost = (args: {
  post: (route: string, body: unknown) => Promise<Response>;
  turnId: string;
  conversationId: string;
  threadId: string;
  secureValues?: CloudSecureValueStore;
  commandScope?: CloudSecureCommandScope;
  browser?: CloudBrowserBridge;
  /** Given when this task's cards outlive their call (UserAskWaiting). */
  logins?: TaskLogins;
}): CloudUserAskHost => {
  /** The cards our requests wait for, by request: two of them may share one card (the store tells them apart). */
  const openAsks = new Map<string, string>();
  const readerOf = (reader: string): { reader?: string } => (args.logins ? { reader } : {});
  let shutdownNote: string | null = null;

  const attempt = async (body: Record<string, unknown>): Promise<unknown> => {
    let response: Response;
    try {
      response = await args.post(CLOUD_USER_ASK_PATH, {
        turnId: args.turnId,
        ...body,
      });
    } catch (error) {
      throw new TransientAskError(
        `Stella's cloud could not be reached (${(error as Error).message || "connection failed"}).`,
      );
    }
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      const message =
        detail?.error ?? `The ask could not be registered (${response.status}).`;
      throw TRANSIENT_STATUSES.has(response.status)
        ? new TransientAskError(message)
        : new Error(message);
    }
    try {
      return (await response.json()) as unknown;
    } catch (error) {
      throw new TransientAskError(
        `The reply from Stella's cloud was cut off (${(error as Error).message}).`,
      );
    }
  };

  const request = async (body: Record<string, unknown>): Promise<unknown> => {
    for (let index = 0; ; index += 1) {
      try {
        return await attempt(body);
      } catch (error) {
        if (
          !(error instanceof TransientAskError) ||
          index >= RETRY_DELAYS_MS.length ||
          shutdownNote
        ) {
          throw error;
        }
        await sleep(RETRY_DELAYS_MS[index]!);
      }
    }
  };

  const cancel = async (askId: string, reader: string): Promise<void> => {
    openAsks.delete(reader);
    await request({ op: "cancel", askId, ...readerOf(reader) }).catch(() => undefined);
  };

  const readAnswer = async (askId: string, reader: string): Promise<AnswerRead> =>
    (await attempt({ op: "answer", askId, ...readerOf(reader) })) as AnswerRead;

  let ownerResolves = true;
  const resolveAnswer = async (askId: string, reader: string): Promise<AnswerRead> => {
    if (ownerResolves) {
      try {
        return (await attempt({ op: "resolve", askId, ...readerOf(reader) })) as AnswerRead;
      } catch (error) {
        if (error instanceof TransientAskError) throw error;
        ownerResolves = false;
      }
    }
    return await readAnswer(askId, reader);
  };

  const register = async (body: Record<string, unknown>): Promise<{ askId: string; reader: string; shown?: ShownCard; expiresAt?: number; unreadable?: boolean }> => {
    const ownId = randomUUID();
    const registered = (await request({
      op: "register",
      askId: ownId,
      conversationId: args.conversationId,
      ...body,
    })) as { ask?: Partial<Pick<UserAsk, "askId" | "toolCallId" | "expiresAt" | "detail">>; unreadable?: unknown } | null;
    // A card this task already has open, after its workspace or the server restarted, is the same card, not a second one.
    const continued = args.logins ? registered?.ask?.askId : undefined;
    const askId = typeof continued === "string" && continued ? continued : ownId;
    if (registered?.unreadable === true) return { askId, reader: ownId, unreadable: true };
    openAsks.set(ownId, askId);
    const expiresAt = registered?.ask?.expiresAt;
    const { toolCallId: cardId, detail } = (args.logins && registered?.ask) || {};
    return {
      askId,
      reader: ownId,
      ...(cardId ? { shown: { cardId, ...(detail?.kind === "question" && detail.card ? { card: detail.card } : {}) } } : {}),
      ...(typeof expiresAt === "number" ? { expiresAt } : {}),
    };
  };

  /** Leaves the card with the user and ends this call. An answer that arrived meanwhile is returned instead. */
  const leaveOpen = async (askId: string, reader: string): Promise<AnswerRead | null> => {
    const read = (await request({ op: "defer", askId, ...readerOf(reader) })) as AnswerRead;
    if (read.state !== "pending") return read;
    openAsks.delete(reader);
    return null;
  };

  const waitForAnswer = async (input: {
    askId: string;
    reader: string;
    deadlineAt: number | null;
    onDefault: () => UserAskResolution;
    onAnswer?: (read: AnswerRead) => Promise<UserAskResolution>;
    leave?: { waitMs: number; tool: string };
  }): Promise<UserAskResolution | UserAskWaiting | UserAskTakenOver> => {
    const leaveAt = input.leave && args.logins ? Date.now() + input.leave.waitMs : null;
    let delay = FIRST_POLL_MS;
    let failingSince: number | null = null;
    let failures = 0;
    let resolving = false;
    while (true) {
      if (shutdownNote) {
        return {
          outcome: "canceled",
          askId: input.askId,
          at: Date.now(),
          note: shutdownNote,
        };
      }
      const now = Date.now();
      const due = input.deadlineAt !== null && now >= input.deadlineAt;
      const leaving = leaveAt !== null && now >= leaveAt;
      if (!due && !leaving) {
        const remaining = Math.min(
          delay,
          input.deadlineAt === null ? delay : input.deadlineAt - now,
          leaveAt === null ? delay : leaveAt - now,
        );
        await sleep(Math.max(250, remaining));
      } else if (resolving || failures > 0) {
        await sleep(delay);
      }
      resolving = due;
      let read: AnswerRead;
      try {
        if (leaving && !due) {
          const closed = await leaveOpen(input.askId, input.reader);
          if (!closed) return { outcome: "waiting", askId: input.askId, note: userAskWaitingNote(input.leave!.tool) };
          read = closed;
        } else {
          read = due ? await resolveAnswer(input.askId, input.reader) : await readAnswer(input.askId, input.reader);
        }
        failingSince = null;
        failures = 0;
      } catch (error) {
        if (error instanceof TransientAskError) {
          failingSince ??= Date.now();
          if (Date.now() - failingSince < ANSWER_OUTAGE_MAX_MS) {
            delay =
              RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]!;
            failures += 1;
            continue;
          }
        }
        openAsks.delete(input.reader);
        return {
          outcome: "canceled",
          askId: input.askId,
          at: Date.now(),
          note: `That question could not be kept open: ${(error as Error).message}`,
        };
      }
      delay = ANSWER_POLL_MS;
      if (read.takenOver) {
        openAsks.delete(input.reader);
        return { outcome: "taken_over", askId: input.askId, note: USER_ASK_TAKEN_OVER_NOTE };
      }
      if (input.deadlineAt !== null && (read.state === "defaulted" || read.late)) {
        openAsks.delete(input.reader);
        return input.onDefault();
      }
      if (read.answer && input.onAnswer) {
        openAsks.delete(input.reader);
        try {
          return await input.onAnswer(read);
        } catch (error) {
          return {
            outcome: "canceled",
            askId: input.askId,
            at: Date.now(),
            note: `The answer could not be opened here: ${(error as Error).message}`,
          };
        }
      }
      const resolution = answeredResolution(input.askId, read);
      if (resolution) {
        openAsks.delete(input.reader);
        return resolution;
      }
      if (read.state === "canceled") {
        openAsks.delete(input.reader);
        const reason = normalizeUserAskDeclineReason(read.reason);
        if (reason === USER_ASK_TASK_STOPPED_REASON) {
          return { outcome: "canceled", askId: input.askId, at: Date.now(), note: USER_ASK_WITHDRAWN_NOTE };
        }
        return {
          outcome: "declined",
          askId: input.askId,
          at: Date.now(),
          note: userAskDeclinedNote(reason),
          ...(reason ? { reason } : {}),
        };
      }
      if (read.state === "expired") {
        openAsks.delete(input.reader);
        return {
          outcome: "expired",
          askId: input.askId,
          at: Date.now(),
          note: USER_ASK_EXPIRED_NOTE,
        };
      }
      if (due) {
        delay = Math.min(
          ANSWER_POLL_MS,
          Math.max(RESOLVE_PENDING_POLL_MS, (read.deadlineAt ?? 0) - Date.now()),
        );
      }
    }
  };

  // Answered cards (and what came of them) go into the conversation so every device shows the record.
  const cardRecords = new Map<string, ActionCardRecord>();
  const publishCard = async (askRequest: AskUserRequest): Promise<void> => {
    let record = askRequest.cardRecord;
    if (record) cardRecords.set(record.cardId, record);
    else if (askRequest.cardResult) {
      const known = cardRecords.get(askRequest.cardResult.cardId);
      if (!known) return;
      record = { ...known, result: askRequest.cardResult.result };
      cardRecords.set(record.cardId, record);
    }
    if (!record) return;
    await attempt({ op: "card", conversationId: args.conversationId, record }).catch(() => undefined);
  };

  const askUser = async (
    askRequest: AskUserRequest,
  ): Promise<(UserAskResolution & { shown?: ShownCard }) | UserAskWaiting | UserAskTakenOver> => {
    if (askRequest.cardResult || askRequest.cardRecord) {
      await publishCard(askRequest);
      return { outcome: "canceled", askId: "", at: Date.now(), note: "" };
    }
    const blocking = askRequest.blocking === true;
    const timeoutMs = blocking ? null : clampUserAskTimeoutMs(askRequest.timeoutMs);
    const detail: UserAskDetail = {
      kind: "question",
      questions: blocking
        ? askRequest.questions.map(({ defaultChoiceId: _default, ...question }) => question)
        : askRequest.questions,
      ...(askRequest.card ? { card: askRequest.card } : {}),
    };
    const { askId, reader, shown } = await register({
      kind: "question",
      toolCallId: askRequest.toolCallId ?? randomUUID(),
      blocking,
      ...(timeoutMs === null ? {} : { timeoutMs }),
      detail,
    });
    const resolution = await waitForAnswer({
      askId,
      reader,
      deadlineAt: timeoutMs === null ? null : Date.now() + timeoutMs,
      onDefault: () => userAskDefaultedResolution(askId, detail, Date.now()),
      ...(askRequest.waitMs === undefined ? {} : { leave: { waitMs: askRequest.waitMs, tool: "ask_user" } }),
    });
    return shown && resolution.outcome !== "waiting" && resolution.outcome !== "taken_over" ? { ...resolution, shown } : resolution;
  };

  const ownerOf = (request: { agentId?: string; conversationId?: string }): string =>
    request.agentId || request.conversationId || args.threadId;

  const place = async (
    opened: Opened,
    field: UserAskField,
    value: string,
    owner: string,
  ): Promise<void> => {
    const store = args.secureValues!;
    const hidden = !field.sensitive && store.hides(value);
    if (!field.sensitive && !hidden) {
      opened.values[field.id] = value;
      return;
    }
    const held = await store.hold(value, field.label, owner);
    opened.handles[field.id] = held.handle;
    opened.freshUntil = Math.max(opened.freshUntil, held.expiresAt);
    if (hidden) opened.asHandles.push(field.id);
  };

  const openField = (
    key: UserAskRecipientSecret,
    askId: string,
    fieldId: string,
    sealed: UserAskSealedValue,
  ): string =>
    openUserAskSealedValue({ sealed, secret: key, askId, fieldId });

  const release = async (input: {
    releaseId: string;
    key: UserAskRecipientSecret;
    secureRequest: SecureInputRequest;
    fields: readonly UserAskField[];
    service: string;
    account?: string;
  }): Promise<SavedValueReleaseResult> => {
    try {
      return (await request({
        op: "release",
        releaseId: input.releaseId,
        service: input.service,
        ...(input.account ? { account: input.account } : {}),
        purpose: input.secureRequest.purpose,
        fields: releaseFields(input.fields),
        recipientKey: input.key.recipientKey,
      })) as SavedValueReleaseResult;
    } catch (error) {
      console.error(`saved value release failed: ${(error as Error).message}`);
      return { found: false, savedHere: [], reason: "no_computer" };
    }
  };

  const requestSecureInput = async (
    secureRequest: SecureInputRequest,
  ): Promise<UserAskResolution | UserAskWaiting | UserAskTakenOver | SecureInputNotSaved> => {
    const id = loginId(secureRequest);
    const known = secureRequest.savedOnly ? undefined : args.logins?.held.get(id);
    const held = known && known.expiresAt > Date.now() ? known : undefined;
    const fields = cloudFields(secureRequest.fields ?? []);
    if (fields.length === 0) {
      throw new Error("Describe at least one field to collect.");
    }
    const store = args.secureValues;
    if (!store && fields.some((field) => field.sensitive)) {
      throw new Error(
        "This task has nowhere to keep a sensitive value, so it can ask only for values it may read.",
      );
    }
    const owner = ownerOf(secureRequest);
    const service = secureRequest.save?.service ?? "";
    const account = secureRequest.save?.account ?? "";
    const replace = secureRequest.save?.replace === true;
    const byId = new Map(fields.map((field) => [field.id, field]));

    let prefill: Prefill | null = held?.prefill ?? null;
    if (service && !replace && store && !held) {
      const releaseId = randomUUID();
      const key = createUserAskRecipientKey();
      const released = await release({
        releaseId,
        key,
        secureRequest,
        fields,
        service,
        ...(account ? { account } : {}),
      });
      if (released.found) {
        const opened = emptyOpened();
        const covered: string[] = [];
        for (const [fieldId, sealed] of Object.entries(released.sealed)) {
          const field = byId.get(fieldId);
          if (!field) continue;
          const value = openField(key, releaseId, fieldId, sealed);
          if (!value) continue;
          await place(opened, field, value, owner);
          covered.push(fieldId);
        }
        const saved: UserAskSavedValueNote = {
          label: released.saved.label,
          ...(released.saved.account ? { account: released.saved.account } : {}),
          reused: true,
          remembered: true,
          savedAt: released.saved.savedAt,
          ...(released.saved.service
            ? { service: released.saved.service, askedService: released.saved.askedService ?? service }
            : {}),
        };
        const missing = fields.filter((field) => !field.optional && !covered.includes(field.id));
        if (missing.length === 0) {
          return {
            outcome: "answered",
            askId: `saved:${releaseId}`,
            ...(Object.keys(opened.values).length > 0 ? { values: opened.values } : {}),
            ...(Object.keys(opened.handles).length > 0 ? { handles: opened.handles } : {}),
            ...(opened.asHandles.length > 0 ? { asHandles: opened.asHandles } : {}),
            ...(opened.freshUntil ? { freshUntil: opened.freshUntil } : {}),
            heldBy: "cloud_task",
            saved,
            answeredAt: Date.now(),
          };
        }
        if (covered.length > 0) prefill = { opened, covered, saved };
      } else {
        if (released.message && !secureRequest.savedOnly) throw new Error(released.message);
        if (secureRequest.savedOnly) {
          return {
            outcome: "not_saved",
            savedHere: released.savedHere,
            reason: released.reason,
            ...(released.message ? { message: released.message } : {}),
          };
        }
      }
    }
    if (secureRequest.savedOnly) {
      return { outcome: "not_saved", savedHere: [], reason: "not_saved" };
    }

    const key = held?.key ?? createUserAskRecipientKey();
    const askFields = prefill ? fields.filter((field) => !prefill!.covered.includes(field.id)) : fields;
    const label = service ? savedValueLabel(service, account) || secureRequest.purpose : "";
    const { askId, reader, expiresAt, unreadable } = await register({
      kind: "secure_input",
      toolCallId: secureRequest.toolCallId ?? randomUUID(),
      blocking: true,
      detail: {
        kind: "secure_input",
        purpose: secureRequest.purpose,
        ...(secureRequest.detail ? { detail: secureRequest.detail } : {}),
        fields: askFields,
        ...(service
          ? {
              save: {
                service,
                ...(account ? { account } : {}),
                label: prefill ? prefill.saved.label : label,
                ...(replace ? { replacing: true } : {}),
                ...(prefill ? { usingSaved: true } : {}),
              },
            }
          : {}),
      },
      ...(store ? { recipientKey: key.recipientKey } : {}),
    });
    if (unreadable) {
      return {
        outcome: "canceled",
        askId,
        at: Date.now(),
        note: "The user already filled this card in, but the workspace that could open their answer was replaced since, so it can't be read any more, and nothing they saved matches either. Ask once more, and say in `detail` that their first answer was lost when Stella restarted.",
      };
    }
    const login: HeldLogin = {
      askId,
      key,
      prefill,
      title: secureRequest.purpose,
      startedAt: held?.startedAt ?? Date.now(),
      expiresAt: expiresAt ?? Date.now() + USER_ASK_SECURE_INPUT_TTL_MS,
      waiting: false,
    };
    args.logins?.held.set(id, login);
    const resolution = await waitForAnswer({
      askId,
      reader,
      deadlineAt: null,
      ...(secureRequest.waitMs === undefined ? {} : { leave: { waitMs: secureRequest.waitMs, tool: "request_secure_input" } }),
      onDefault: () => ({
        outcome: "canceled",
        askId,
        at: Date.now(),
        note: "That request for values was closed before it was answered.",
      }),
      onAnswer: async (read) => {
        const answer = read.answer!;
        if (answer.kind !== "fields") {
          throw new Error("The answer was not field values.");
        }
        const opened = prefill?.opened ?? emptyOpened();
        const given: UserAskField[] = [];
        for (const entry of answer.fields) {
          const field = byId.get(entry.fieldId);
          if (!field) continue;
          if (entry.kind === "plain" && field.sensitive) {
            throw new Error(`${field.label} came back unsealed, so it was not used.`);
          }
          const value =
            entry.kind === "sealed"
              ? openField(key, askId, entry.fieldId, entry.sealed)
              : entry.value;
          if (!value && field.optional) continue;
          if (store) await place(opened, field, value, owner);
          else opened.values[field.id] = value;
          given.push(field);
        }
        let saved: UserAskSavedValueNote | undefined;
        if (service && given.some((field) => field.sensitive && userAskFieldIsRememberable(field))) {
          const remembered = answer.remember !== false;
          saved = {
            label: prefill ? prefill.saved.label : label,
            ...(account ? { account } : {}),
            reused: false,
            remembered,
            ...(remembered && replace ? { replaced: true } : {}),
          };
        }
        if (prefill) {
          saved = {
            ...(saved ?? { remembered: false }),
            label: prefill.saved.label,
            reused: false,
            fromSaved: prefill.covered,
            ...(prefill.saved.service
              ? { service: prefill.saved.service, askedService: prefill.saved.askedService! }
              : {}),
          };
        }
        const userNote = normalizeUserAskNote(answer.note);
        return {
          outcome: "answered",
          askId,
          ...(Object.keys(opened.values).length > 0 ? { values: opened.values } : {}),
          ...(Object.keys(opened.handles).length > 0 ? { handles: opened.handles } : {}),
          ...(opened.asHandles.length > 0 ? { asHandles: opened.asHandles } : {}),
          ...(opened.freshUntil ? { freshUntil: opened.freshUntil } : {}),
          ...(store ? { heldBy: "cloud_task" as const } : {}),
          ...(saved ? { saved } : {}),
          ...(userNote ? { userNote } : {}),
          answeredAt: read.answeredAt ?? Date.now(),
          ...(read.late ? { late: true } : {}),
        };
      },
    });
    if (resolution.outcome === "waiting") args.logins?.held.set(id, { ...login, waiting: true });
    else args.logins?.held.delete(id);
    return resolution;
  };

  /** Forgets the login cards that closed without an answer while no call waited for them. */
  const refresh = async (): Promise<void> => {
    for (const [id, login] of [...(args.logins?.held ?? [])]) {
      if (!login.waiting || !login.askId) continue;
      const read = await (attempt({ op: "answer", askId: login.askId, peek: true }) as Promise<AnswerRead>).catch(() => undefined);
      if (read && !read.answer && read.state !== "pending" && args.logins!.held.get(id) === login) args.logins!.held.delete(id);
    }
  };

  const useSecureValue = async (useRequest: SecureValueUseRequest) => {
    if (!args.secureValues || !args.commandScope) {
      return {
        handle: useRequest.handle,
        target: useRequest.target.kind,
        usedAt: Date.now(),
        detail: "This task holds no secure values.",
        ok: false,
      };
    }
    return await useCloudSecureValue({
      store: args.secureValues,
      owner: ownerOf(useRequest),
      handle: useRequest.handle,
      target: useRequest.target,
      scope: args.commandScope,
      ...(args.browser ? { browser: args.browser } : {}),
    });
  };

  return {
    handlers: { askUser, requestSecureInput, useSecureValue },
    refresh,
    cancelOpenAsks: async (note: string) => {
      shutdownNote = note;
      const pending = [...openAsks];
      openAsks.clear();
      await Promise.all(pending.map(async ([reader, askId]) => await cancel(askId, reader)));
    },
  };
};
