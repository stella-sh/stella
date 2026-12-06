/**
 * Fields newer clients add to requests Stella's cloud took before them: `scheduled` (a scheduled run keeps that
 * fact wherever it runs; the cloud keeps it on the agent's thread and every dispatch of it carries it) and
 * `starterDebt` (what the computer an agent leaves knows it still owes its starter, from its ordered ledger).
 *
 * A cloud from before a field refuses it ("<field> is not allowed"); the same request then goes again without
 * that field, so the request does what it did before the field existed.
 */
const NEWER_FIELDS = ["scheduled", "starterDebt"] as const;
type NewerFields = { scheduled?: true; starterDebt?: "owed" | "settled" };

export const sendNewerFields = async <A extends NewerFields, R>(args: A, call: (args: A) => Promise<R>): Promise<R> => {
  let sent: A = args;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call(sent);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const refused = NEWER_FIELDS.find((field) => sent[field] !== undefined && new RegExp(`\\b${field} is not allowed\\b`, "u").test(text));
      if (!refused || attempt >= NEWER_FIELDS.length) throw error;
      const { [refused]: _refused, ...rest } = sent;
      sent = rest as A;
    }
  }
};

/** @deprecated name kept for callers from before `starterDebt`. */
export const sendScheduledField = sendNewerFields;