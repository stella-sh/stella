import {
  USER_ASK_MAX_OPTIONS,
  USER_ASK_MAX_QUESTIONS,
  USER_ASK_MAX_TIMEOUT_MS,
  USER_ASK_MIN_OPTIONS,
  USER_ASK_MIN_TIMEOUT_MS,
  clampUserAskTimeoutMs,
  normalizeUserAskQuestions,
  userAskReadableAnswers,
  type UserAskQuestion,
  type UserAskQuestionResponse,
  type UserAskResolution,
  type UserAskSavedValueNote,
} from "@stella/contracts/user-ask";
import {
  actionCardQuestion,
  actionCardResultOf,
  normalizeActionCard,
  type ActionCard,
  type ActionCardResult,
} from "@stella/contracts/action-cards";

export const ASK_USER_TOOL_NAME = "ask_user";

export const AT_COMPUTER_DESCRIPTION =
  "True when answering needs the person at this computer (a CAPTCHA or sign-in in its browser, a dialog on its screen): the card shows only on this computer's screen and never pushes to their phone. A task that just used this computer's browser or screen and asks about it gets this by default; pass false when the answer could come from anywhere.";

export const ASK_USER_TOOL_LABEL = "Ask the user";

export const ASK_USER_TOOL_WORKING_TEXT = "Asking";

export const ASK_USER_TOOL_DESCRIPTION =
  "Show the user a card with up to four multiple-choice questions. It interrupts them and can push to their phone, so it is for go-aheads (spending money, deleting their data when they didn't ask for that, sending or posting as them, deploying or releasing), things that need their hands or consent (sign-in, 2FA, an approval), and real forks where a wrong guess is costly to redo; otherwise decide and say what you chose. A request that asks for the outcome (“get rid of the duplicates”) is the go-ahead, and a go-ahead already given covers the rest of that task. Open-ended questions go in plain prose, not a card. Questions appear one at a time on every device; the user picks, types an answer, or skips. Without blocking, each question proceeds with its default_choice when the timeout passes, and a later answer still reaches you; keep working on what doesn't depend on it. The chat shows the user's answers, so don't repeat them back.\n\nWhen the go-ahead is for paying, sending or posting as the user, or another action you'd confirm anyway, pass `card` instead of questions or a confirmation in prose: it replaces that ask, never adds one, so don't card what the request already covers. It draws the exact thing (the order with its total on the Pay button, the message as it will go out, the action) and the user answers in one tap; it waits with no default and goes straight to them. Paying always needs this tap. An email always asks, each exact message. A post or message, or an action without a warning, can also be allowed for the rest of the task or always (rule names what Always covers); later matching cards then come back allowed at once (allowedByRule names the rule) with no card. A takeover card shows a page in this computer's browser that needs their hands (CAPTCHA, passkey, bank check) with I'm done / Skip, only on this computer; call tab.show() first so Take over lands on it. In Stella's cloud browser use browser.requestLoginTakeover instead. Once you act on an approved card, call again with card_result {card_id, status: paid|sent|done|failed, confirmation?, note?}: the card in the chat becomes the receipt.";


export const ASK_USER_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: USER_ASK_MAX_QUESTIONS,
      description: `1–${USER_ASK_MAX_QUESTIONS} related questions answered in one pass.`,
      items: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description:
              "Short stable id you will read back, e.g. `scope`. Optional.",
          },
          question: {
            type: "string",
            description: "One short question.",
          },
          detail: {
            type: "string",
            description: "Optional context shown under it.",
          },
          options: {
            type: "array",
            minItems: USER_ASK_MIN_OPTIONS,
            maxItems: USER_ASK_MAX_OPTIONS,
            description: `${USER_ASK_MIN_OPTIONS}–${USER_ASK_MAX_OPTIONS} answers; the user can also type or skip.`,
            items: {
              type: "object",
              properties: {
                id: {
                  type: "string",
                  description:
                    "Short stable id you will read back, e.g. `keep`.",
                },
                label: { type: "string", description: "Button text." },
                hint: { type: "string", description: "Optional sub-label." },
              },
              required: ["id", "label"],
            },
          },
          default_choice: {
            type: "string",
            description:
              "Option id used when the timeout passes. Required unless blocking.",
          },
        },
        required: ["question", "options"],
      },
    },
    timeout_ms: {
      type: "number",
      minimum: USER_ASK_MIN_TIMEOUT_MS,
      maximum: USER_ASK_MAX_TIMEOUT_MS,
      description: "How long before the defaults apply. Default: three minutes.",
    },
    blocking: {
      type: "boolean",
      description: "Wait with no default, reaching the user urgently (sound, repeated phone pushes). For hard-to-undo actions only.",
    },
    at_computer: {
      type: "boolean",
      description: AT_COMPUTER_DESCRIPTION,
    },
    card: {
      type: "object",
      description:
        "Instead of questions. One of: {type:\"payment\", merchant, site?, items:[{name, detail?, amount?, quantity?}], lines?:[{label, amount}] (shipping, tax), total, currency? (ISO, default USD), pay_with? (\"Visa ••4242\"), ship_to?, valid_until? (ISO time the price holds; default 15 min)}; {type:\"send\", channel: email|post|message, app (\"Gmail\", \"X\"), account?, to:[…], cc?, subject?, body (exactly what goes out), attachments?:[file names]}; {type:\"action\", title (\"Create an issue in stella-sh/stella\"), app?, account?, summary?, details?, warning? (\"Can't be undone\"), rule? (what Always allow covers, in plain words)}; {type:\"takeover\", site, url?, instruction (\"Solve the CAPTCHA, then press I'm done\"), screenshot? (path to a PNG/JPEG of the page), browser? in-app|external}.",
    },
    card_result: {
      type: "object",
      description: "After acting on an approved card: {card_id (from its answer), status: paid|sent|done|failed, confirmation? (order or booking number), note?}. Shows no card.",
    },
  },
  required: [],
};

export type PreparedAskUser =
  | {
      ok: true;
      questions: readonly UserAskQuestion[];
      blocking: boolean;
      timeoutMs?: number;
      /** The caller's at_computer, when it gave one. */
      atComputer?: boolean;
      card?: ActionCard;
    }
  | { ok: true; cardResult: { cardId: string; result: ActionCardResult } }
  | { ok: false; error: string };

const prepareCard = (args: Record<string, unknown>, options: { orchestrator: boolean }): PreparedAskUser | null => {
  if (args.card_result !== undefined) {
    const raw = (args.card_result ?? {}) as Record<string, unknown>;
    const cardId = typeof raw.card_id === "string" ? raw.card_id.trim().slice(0, 160) : typeof raw.cardId === "string" ? raw.cardId.trim().slice(0, 160) : "";
    const result = actionCardResultOf(raw);
    if (!cardId || !result) return { ok: false, error: "card_result needs card_id (from the card's answer) and status: paid, sent, done or failed." };
    return { ok: true, cardResult: { cardId, result } };
  }
  if (args.card === undefined) return null;
  if ((args.card as Record<string, unknown> | null)?.browser === "cloud") {
    return { ok: false, error: "Stella's cloud browser hands a page to the user with its own live view on any of their devices: call browser.requestLoginTakeover instead of a takeover card." };
  }
  const card = normalizeActionCard(args.card);
  if (!card) {
    return {
      ok: false,
      error:
        "That card is missing what it needs: payment needs merchant and a total above zero; send needs body (and to, for email); action needs title; takeover needs site (or url) and instruction.",
    };
  }
  if (options.orchestrator) {
    return { ok: false, error: "Cards wait for the user with no default, so the task doing the paying, sending or action shows them; have that task call ask_user with this card." };
  }
  // A takeover needs hands on the page on this computer, so it shows only here and never pushes to the phone.
  const atComputer = card.type === "takeover" ? true : typeof args.at_computer === "boolean" ? args.at_computer : undefined;
  return { ok: true, questions: [actionCardQuestion(card)], blocking: true, card, ...(atComputer === undefined ? {} : { atComputer }) };
};

export const prepareAskUser = (
  args: Record<string, unknown>,
  options: { orchestrator: boolean },
): PreparedAskUser => {
  const card = prepareCard(args, options);
  if (card) return card;
  const questions = normalizeUserAskQuestions(args);
  if (questions.length === 0) return { ok: false, error: "questions is required." };
  const thin = questions.find(
    (question) => question.options.length < USER_ASK_MIN_OPTIONS,
  );
  if (thin) {
    return {
      ok: false,
      error: `Give "${thin.question}" between ${USER_ASK_MIN_OPTIONS} and ${USER_ASK_MAX_OPTIONS} concrete options. The user can always type their own answer or skip.`,
    };
  }
  const blocking = !options.orchestrator && args.blocking === true;
  if (!blocking) {
    const missing = questions.find(
      (question) => question.defaultChoiceId === undefined,
    );
    if (missing) {
      return {
        ok: false,
        error: options.orchestrator
          ? `Your asks are always timed: give every question a default_choice set to one of its option ids ("${missing.question}" has none). For a hard-to-undo action, have the agent doing it ask instead.`
          : `A timed ask needs default_choice on every question, set to one of its option ids, so the work can continue without an answer ("${missing.question}" has none). Use blocking only for hard-to-undo actions.`,
      };
    }
  }
  return {
    ok: true,
    questions,
    blocking,
    ...(typeof args.at_computer === "boolean" ? { atComputer: args.at_computer } : {}),
    ...(blocking
      ? {}
      : { timeoutMs: clampUserAskTimeoutMs(args.timeout_ms ?? args.timeoutMs) }),
  };
};

const modelAnswers = (
  questions: readonly UserAskQuestion[],
  responses: readonly UserAskQuestionResponse[],
): Record<string, unknown>[] =>
  questions.map((question) => {
    const response = responses.find((entry) => entry.questionId === question.id);
    if (!response || response.kind === "skipped") {
      return { id: question.id, skipped: true };
    }
    if (response.kind === "text") return { id: question.id, text: response.text };
    return { id: question.id, choice: response.choiceId };
  });

const cloudSavedValueNote = (saved: UserAskSavedValueNote, under: string, replace: string): string => {
  if (saved.reused) {
    return `Reused the value the user saved in Stella for "${saved.label}": one of their computers released it to this task, sealed to this task's own key, without asking the user.${under} ${replace}`;
  }
  if (saved.fromSaved?.length) {
    return `${saved.fromSaved.join(", ")} came from the value the user saved in Stella for "${saved.label}"; the user gave only the rest.${under} ${replace}`;
  }
  if (saved.remembered) {
    return saved.replaced
      ? `The user gave a replacement; the device they answered on overwrites the saved value for "${saved.label}".`
      : `The user chose to remember this as "${saved.label}"; it is saved on their devices, and later requests with the same service and account get it without asking while one of their computers is online, or with one tap on their phone otherwise.`;
  }
  return "The user chose not to remember this.";
};

const savedValueNote = (saved: UserAskSavedValueNote, cloud = false): string => {
  const under = saved.service
    ? ` It is saved under the service "${saved.service}", the closest match to "${saved.askedService ?? ""}".`
    : "";
  const replace = saved.service
    ? `If the login fails because this saved value is out of date, call request_secure_input again with service "${saved.service}" and replace_saved: true; if it is the wrong account or site altogether, call again with your own service and replace_saved: true, which saves the right one separately.`
    : "If it turns out to be wrong (the login fails), call request_secure_input again with the same service and account and replace_saved: true to ask once for the right one.";
  if (cloud) return cloudSavedValueNote(saved, under, replace);
  if (saved.reused) {
    return `Reused the value the user saved${saved.synced ? " in Stella" : " on this computer"} for "${saved.label}" without asking the user.${under} ${replace}`;
  }
  if (saved.fromSaved?.length) {
    const kept = saved.remembered
      ? " What they gave was added to the saved value."
      : "";
    return `${saved.fromSaved.join(", ")} came from the value the user saved${saved.synced ? " in Stella" : " on this computer"} for "${saved.label}"; the user gave only the rest.${kept}${under} ${replace}`;
  }
  if (saved.remembered) {
    return saved.replaced
      ? `The user gave a replacement; it overwrote the saved value for "${saved.label}".`
      : saved.synced
        ? `The user chose to remember this as "${saved.label}"; it is saved on their devices, so later requests with the same service and account reuse it without asking here and on their other devices; a cloud task gets it without asking while one of their computers is online, or with one tap on their phone otherwise.`
        : `The user chose to remember this on this computer as "${saved.label}"; later requests with the same service and account reuse it without asking.`;
  }
  return "The user chose not to remember this on this computer.";
};

const clockTime = (at: number): string => {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

const handlesNote = (resolution: Extract<UserAskResolution, { outcome: "answered" }>): string => {
  const parts: string[] = [];
  if (resolution.freshUntil && resolution.heldBy === "cloud_task") {
    const until = new Date(resolution.freshUntil);
    const at = `${String(until.getUTCHours()).padStart(2, "0")}:${String(until.getUTCMinutes()).padStart(2, "0")} UTC`;
    parts.push(
      `These handles are held only by this task's own process in Stella's cloud: they stay usable by you for 30 minutes (until ${at}) or until this turn ends, whichever comes first. Use one as many times as you need, and if a fill lands in the wrong field, fill it again into the right one (into.mode "move" clears it from the wrong one). Never ask the user again for a value you still hold a handle for; once they stop working, request_secure_input finds a saved value again without asking.`,
    );
  } else if (resolution.freshUntil) {
    parts.push(
      `Handles not saved on this computer stay usable by you until ${clockTime(resolution.freshUntil)} (30 minutes): use one as many times as you need, and if a fill lands in the wrong field, fill it again into the right one (into.mode "move" clears it from the wrong one). Never ask the user again for a value you still hold a handle for.`,
    );
  }
  if (resolution.asHandles?.length) {
    parts.push(
      `${resolution.asHandles.join(", ")} came back as a handle rather than text because Stella hides that text from you (it matches a saved secret); fill it with use_secure_value like the others.`,
    );
  }
  return parts.join(" ");
};

export const userAskResolutionResult = (
  resolution: UserAskResolution,
  questions: readonly UserAskQuestion[] = [],
  request?: string,
): { result: Record<string, unknown>; details: Record<string, unknown> } => {
  const shown = request ? { request } : {};
  if (resolution.outcome === "answered") {
    const shared = {
      ...(resolution.values ? { values: resolution.values } : {}),
      ...(resolution.handles ? { handles: resolution.handles } : {}),
      ...(resolution.saved
        ? {
            saved: resolution.saved,
            note: savedValueNote(resolution.saved, resolution.heldBy === "cloud_task"),
          }
        : {}),
      ...(handlesNote(resolution) ? { handlesNote: handlesNote(resolution) } : {}),
      ...(resolution.userNote ? { userNote: resolution.userNote } : {}),
      ...(resolution.late ? { late: true } : {}),
    };
    return {
      result: {
        outcome: "answered",
        ...(resolution.responses
          ? { answers: modelAnswers(questions, resolution.responses) }
          : {}),
        ...shared,
      },
      details: {
        outcome: "answered",
        ...(resolution.responses
          ? { answers: userAskReadableAnswers(questions, resolution.responses) }
          : {}),
        ...shared,
        ...shown,
      },
    };
  }
  if (resolution.outcome === "defaulted") {
    return {
      result: {
        outcome: "defaulted",
        answers: modelAnswers(questions, resolution.responses),
        note: resolution.note,
      },
      details: {
        outcome: "defaulted",
        answers: userAskReadableAnswers(questions, resolution.responses),
        note: resolution.note,
      },
    };
  }
  const ended = {
    outcome: resolution.outcome,
    note: resolution.note,
    ...(resolution.reason ? { userNote: resolution.reason } : {}),
  };
  return { result: ended, details: { ...ended, ...shown } };
};
