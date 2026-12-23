/**
 * Accounts whose managed calls never go to a Meta model on any host (Meta, Vertex, OpenRouter), so one
 * person's blocked requests can't cost everyone the models. The ids are account data and this repo is public:
 * they come from the MANAGED_META_HOLD_ACCOUNTS secret, separated by commas or whitespace, and are never logged.
 * A list with any entry that isn't an account id is ignored as a whole, as if it weren't set.
 */
const ACCOUNT_ID = /^[A-Za-z0-9_-]{16,128}$/u;

let parsedFrom: string | undefined;
let parsed: ReadonlySet<string> = new Set();

const heldAccounts = (env: Env): ReadonlySet<string> => {
  const value: unknown = (env as unknown as Record<string, unknown>).MANAGED_META_HOLD_ACCOUNTS;
  const raw = typeof value === "string" ? value : "";
  if (raw === parsedFrom) return parsed;
  const entries = raw.split(/[\s,]+/u).filter(Boolean);
  const valid = entries.every((entry) => ACCOUNT_ID.test(entry));
  if (!valid) {
    console.error(JSON.stringify({ event: "managed_meta_hold_list_malformed", entries: entries.length }));
  }
  parsedFrom = raw;
  parsed = new Set(valid ? entries : []);
  return parsed;
};

export const isHeldFromMetaModels = (env: Env, ownerId: string): boolean => heldAccounts(env).has(ownerId);

export const isMetaModel = (model: string): boolean => model.startsWith("meta/");
