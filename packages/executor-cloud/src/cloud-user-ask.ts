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
  type UserAskAnswer,
  type UserAskDetail,
  type UserAskField,
  type UserAskResolution,
  type UserAskSavedValueNote,
  type UserAskSealedValue,
  type UserAskState,
} from "@stella/contracts/user-ask";
import type { SavedValueReleaseResult } from "@stella/contracts/saved-values";
import type { CloudBrowserBridge } from "@stella/runtime/kernel/tools/types.js";
import type {
  AskUserRequest,
  SecureInputRequest,
  SecureValueUseRequest,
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
};

type AnswerRead = {
  askId: string;
  state: UserAskState;
  revision: number;
  deadlineAt?: number;
  reason?: string;
  answer?: UserAskAnswer;
  late?: boolean;
  answeredAt?: number;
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
}): CloudUserAskHost => {
  const openAsks = new Set<string>();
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

  const cancel = async (askId: string): Promise<void> => {
    openAsks.delete(askId);
    await request({ op: "cancel", askId }).catch(() => undefined);
  };

  const readAnswer = async (askId: string): Promise<AnswerRead> =>
    (await attempt({ op: "answer", askId })) as AnswerRead;

  let ownerResolves = true;
  const resolveAnswer = async (askId: string): Promise<AnswerRead> => {
    if (ownerResolves) {
      try {
        return (await attempt({ op: "resolve", askId })) as AnswerRead;
      } catch (error) {
        if (error instanceof TransientAskError) throw error;
        ownerResolves = false;
      }
    }
    return await readAnswer(askId);
  };

  const register = async (body: Record<string, unknown>): Promise<string> => {
    const askId = randomUUID();
    await request({
      op: "register",
      askId,
      conversationId: args.conversationId,
      ...body,
    });
    openAsks.add(askId);
    return askId;
  };

  const waitForAnswer = async (input: {
    askId: string;
    deadlineAt: number | null;
    onDefault: () => UserAskResolution;
    onAnswer?: (read: AnswerRead) => Promise<UserAskResolution>;
  }): Promise<UserAskResolution> => {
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
      if (!due) {
        const remaining =
          input.deadlineAt === null ? delay : Math.min(delay, input.deadlineAt - now);
        await sleep(Math.max(250, remaining));
      } else if (resolving || failures > 0) {
        await sleep(delay);
      }
      resolving = due;
      let read: AnswerRead;
      try {
        read = due ? await resolveAnswer(input.askId) : await readAnswer(input.askId);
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
        openAsks.delete(input.askId);
        return {
          outcome: "canceled",
          askId: input.askId,
          at: Date.now(),
          note: `That question could not be kept open: ${(error as Error).message}`,
        };
      }
      delay = ANSWER_POLL_MS;
      if (input.deadlineAt !== null && (read.state === "defaulted" || read.late)) {
        openAsks.delete(input.askId);
        return input.onDefault();
      }
      if (read.answer && input.onAnswer) {
        openAsks.delete(input.askId);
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
        openAsks.delete(input.askId);
        return resolution;
      }
      if (read.state === "canceled") {
        openAsks.delete(input.askId);
        const reason = normalizeUserAskDeclineReason(read.reason);
        return {
          outcome: "declined",
          askId: input.askId,
          at: Date.now(),
          note: userAskDeclinedNote(reason),
          ...(reason ? { reason } : {}),
        };
      }
      if (read.state === "expired") {
        openAsks.delete(input.askId);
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
  ): Promise<UserAskResolution> => {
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
    const askId = await register({
      kind: "question",
      toolCallId: askRequest.toolCallId ?? randomUUID(),
      blocking,
      ...(timeoutMs === null ? {} : { timeoutMs }),
      detail,
    });
    return await waitForAnswer({
      askId,
      deadlineAt: timeoutMs === null ? null : Date.now() + timeoutMs,
      onDefault: () => userAskDefaultedResolution(askId, detail, Date.now()),
    });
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
  ): Promise<UserAskResolution | SecureInputNotSaved> => {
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

    let prefill: { opened: Opened; covered: string[]; saved: UserAskSavedValueNote } | null = null;
    if (service && !replace && store) {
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

    const key = createUserAskRecipientKey();
    const askFields = prefill ? fields.filter((field) => !prefill!.covered.includes(field.id)) : fields;
    const label = service ? savedValueLabel(service, account) || secureRequest.purpose : "";
    const askId = await register({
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
    return await waitForAnswer({
      askId,
      deadlineAt: null,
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
    cancelOpenAsks: async (note: string) => {
      shutdownNote = note;
      const pending = [...openAsks];
      openAsks.clear();
      await Promise.all(pending.map(async (askId) => await cancel(askId)));
    },
  };
};
