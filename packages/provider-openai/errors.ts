export class OpenAIError extends Error {}

const castToError = (value: unknown): Error => {
  if (value instanceof Error) return value;
  try {
    return new Error(typeof value === "object" && value !== null ? JSON.stringify(value) : String(value));
  } catch {
    return new Error(String(value));
  }
};

export class APIError<
  TStatus extends number | undefined = number | undefined,
  THeaders extends Headers | undefined = Headers | undefined,
  TError extends object | undefined = object | undefined,
> extends OpenAIError {
  readonly status: TStatus;
  readonly headers: THeaders;
  readonly error: TError;
  readonly requestID: string | null | undefined;
  readonly code: string | null | undefined;
  readonly param: string | null | undefined;
  readonly type: string | undefined;

  constructor(status: TStatus, error: TError, message: string | undefined, headers: THeaders) {
    super(APIError.makeMessage(status, error, message));
    this.status = status;
    this.headers = headers;
    this.requestID = headers?.get("x-request-id");
    this.error = error;
    const data = error as Record<string, unknown> | undefined;
    this.code = data?.code as string | null | undefined;
    this.param = data?.param as string | null | undefined;
    this.type = data?.type as string | undefined;
  }

  static makeMessage(status: number | undefined, error: unknown, message: string | undefined): string {
    const inner = (error as { message?: unknown } | undefined)?.message;
    const msg = inner
      ? typeof inner === "string"
        ? inner
        : JSON.stringify(inner)
      : error
        ? JSON.stringify(error)
        : message;
    if (status && msg) return `${status} ${msg}`;
    if (status) return `${status} status code (no body)`;
    // A stream's error event has no status: its code is all that says which failure it was.
    const code = (error as { code?: unknown } | undefined)?.code;
    if (msg && typeof code === "string" && /^[a-z][a-z0-9_]{2,60}$/.test(code) && !msg.includes(code)) {
      return `${msg} (${code})`;
    }
    if (msg) return msg;
    return "(no status code or body)";
  }

  static generate(status: number | undefined, errorResponse: unknown, message: string | undefined, headers: Headers | undefined): APIError {
    if (!status || !headers) return new APIConnectionError({ message, cause: castToError(errorResponse) });
    const error = (errorResponse as { error?: object } | undefined)?.error;
    if (status === 400) return new BadRequestError(status, error, message, headers);
    if (status === 401) return new AuthenticationError(status, error, message, headers);
    if (status === 403) return new PermissionDeniedError(status, error, message, headers);
    if (status === 404) return new NotFoundError(status, error, message, headers);
    if (status === 409) return new ConflictError(status, error, message, headers);
    if (status === 422) return new UnprocessableEntityError(status, error, message, headers);
    if (status === 429) return new RateLimitError(status, error, message, headers);
    if (status >= 500) return new InternalServerError(status, error, message, headers);
    return new APIError(status, error, message, headers);
  }
}

export class APIUserAbortError extends APIError<undefined, undefined, undefined> {
  constructor({ message }: { message?: string } = {}) {
    super(undefined, undefined, message || "Request was aborted.", undefined);
  }
}

export class APIConnectionError extends APIError<undefined, undefined, undefined> {
  constructor({ message, cause }: { message?: string | undefined; cause?: Error | undefined }) {
    super(undefined, undefined, message || "Connection error.", undefined);
    if (cause) (this as { cause?: unknown }).cause = cause;
  }
}

export class APIConnectionTimeoutError extends APIConnectionError {
  constructor({ message }: { message?: string } = {}) {
    super({ message: message ?? "Request timed out." });
  }
}

export class BadRequestError extends APIError<400, Headers> {}
export class AuthenticationError extends APIError<401, Headers> {}
export class PermissionDeniedError extends APIError<403, Headers> {}
export class NotFoundError extends APIError<404, Headers> {}
export class ConflictError extends APIError<409, Headers> {}
export class UnprocessableEntityError extends APIError<422, Headers> {}
export class RateLimitError extends APIError<429, Headers> {}
export class InternalServerError extends APIError<number, Headers> {}
