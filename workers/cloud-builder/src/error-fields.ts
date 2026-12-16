const jsonText = (value: unknown, limit: number): string => {
  try {
    const text = JSON.stringify(value, (_key, inner: unknown) =>
      typeof inner === "bigint" ? inner.toString() : inner,
    );
    return (text ?? String(value)).slice(0, limit);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

/**
 * Log fields for any thrown value: Errors keep name/message/code/stack (and their cause), plain objects (RPC
 * failures, tagged Effect errors) keep their message, code and tag or else their JSON, so nothing logs as
 * "[object Object]".
 */
export const errorFields = (error: unknown, depth = 0): Record<string, unknown> => {
  if (error === null || error === undefined || typeof error !== "object") {
    return { message: String(error) };
  }
  const record = error as Record<string, unknown>;
  // pi-durable reports {kind, error}; JSON.stringify would discard the Error's non-enumerable fields.
  if (record.kind === "storage_failed" && "error" in record && depth < 2) {
    return { kind: record.kind, ...(record.error instanceof Error ? { name: record.error.name } : {}), ...errorFields(record.error, depth + 1) };
  }
  const fields: Record<string, unknown> = {};
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value ? value : undefined;
  const message = text(record.message);
  fields.message = message ?? (error instanceof Error ? error.name : jsonText(error, 1_000));
  if (error instanceof Error && error.name !== "Error") fields.name = error.name;
  if (typeof record.code === "string" || typeof record.code === "number") fields.code = record.code;
  if (text(record._tag)) fields.tag = record._tag;
  if (typeof record.status === "number") fields.status = record.status;
  if (error instanceof Error && error.stack) fields.stack = error.stack.slice(0, 2_000);
  if (record.cause !== undefined && depth < 2) fields.cause = errorFields(record.cause, depth + 1);
  return fields;
};
