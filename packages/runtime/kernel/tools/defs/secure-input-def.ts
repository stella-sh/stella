import {
  USER_ASK_FIELD_TYPES,
  USER_ASK_MAX_FIELDS,
  USER_ASK_PRESETS,
} from "@stella/contracts/user-ask";

/** What request_secure_input takes, apart from the handler so a Worker can offer the tool without the host's code. */
export const REQUEST_SECURE_INPUT_PARAMETERS = {
  type: "object",
  properties: {
    purpose: {
      type: "string",
      description:
        "One line on what you need and why, e.g. \"Sign in to the airline to change the seat\".",
    },
    detail: {
      type: "string",
      description: "Optional extra context shown under the purpose.",
    },
    service: {
      type: "string",
      description:
        'The site or service as people name it, e.g. "GitHub" or "Bank of America". A saved value matches on an exact name, a URL or subdomain of it, or the name with words around it; a value the user saves is labelled with it.',
    },
    account: {
      type: "string",
      description:
        "The account on that service (username or email) when you know it. Picks the right saved value when there are several.",
    },
    saved_only: {
      type: "boolean",
      description:
        "Only look in the saved values: return the saved value, or `not_saved` with the names of what is saved, and never show the user a card.",
    },
    at_computer: {
      type: "boolean",
      description:
        "True when only someone at this computer can give it (a code shown on its screen, a sign-in in its browser): the card shows only on this computer's screen and never pushes to their phone.",
    },
    replace_saved: {
      type: "boolean",
      description:
        "The saved value for this service and account was wrong (the login failed): ask the user once for the right one and overwrite the saved one.",
    },
    preset: {
      type: "string",
      enum: [...USER_ASK_PRESETS],
      description:
        'Ready-made fields: "login" gives `username` (readable) and `password` (handle); "card" gives `card_number`, `card_expiry`, `card_cvc` and `postal_code` (each its own handle). The cards show the right keyboards and autofill for them.',
    },
    fields: {
      type: "array",
      maxItems: USER_ASK_MAX_FIELDS,
      description:
        "The fields you need, all in one call. Optional with a preset; add fields to ask for more, or give a preset field's id to relabel it.",
      items: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description:
              "Unique in this request; the answer comes back under it. Well-known ids (card_number, card_expiry, card_cvc, postal_code, username, email, password) get matching keyboards and autofill.",
          },
          label: { type: "string", description: "What to show above the input." },
          type: {
            type: "string",
            enum: [...USER_ASK_FIELD_TYPES],
            description:
              "text (ordinary), secret (masked), code (short one-time code), choice (pick from choices).",
          },
          sensitive: {
            type: "boolean",
            description:
              "True when you must never see the value (the user can override it). Defaults to true for secret fields.",
          },
          placeholder: { type: "string" },
          hint: { type: "string" },
          optional: { type: "boolean" },
          choices: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                label: { type: "string" },
              },
              required: ["id", "label"],
            },
          },
        },
        required: ["id", "label", "type"],
      },
    },
  },
  required: ["purpose", "service"],
};

export const REQUEST_SECURE_INPUT_CLOUD_DESCRIPTION =
  "Get a value only the user has (a login, card, one-time code, address), without asking anyone first. Saved values come first: while one of the user's computers that keeps their saved values is online, a login or card they chose to remember comes back at once, with no card shown, when `service` names it; that computer seals it to a key only this task's process has, so Stella's cloud can never open it. Otherwise the user gets a secure card, sealed the same way, that they can answer on any device (a phone holding the login fills it with one tap). Ask for every field you need in one call. Readable fields come back in `values`; sensitive and masked ones (passwords, card numbers) never reach you: each comes back as its own handle in `handles` under its field id, for `use_secure_value`. A handle lasts 30 minutes or until this turn ends, so never ask twice for a value you hold a handle for; after that, calling again returns a saved value without asking. `saved_only` reports `reason: no_computer` when no such computer is online. The user may add a note (`userNote`, e.g. \"read-only key\") that can change what you should do.";
