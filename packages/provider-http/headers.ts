export type HeadersLike =
  | Headers
  | ReadonlyArray<readonly [string, string | null | undefined]>
  | Record<string, string | readonly string[] | null | undefined>
  | NullableHeaders
  | null
  | undefined;

const NULLABLE = Symbol("stella.nullableHeaders");

export type NullableHeaders = { [NULLABLE]: true; values: Headers; nulls: Set<string> };

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function* iterate(headers: HeadersLike): Generator<readonly [string, string | null]> {
  if (!headers) return;
  if (NULLABLE in headers) {
    yield* (headers as NullableHeaders).values.entries();
    for (const name of (headers as NullableHeaders).nulls) yield [name, null];
    return;
  }
  if (headers instanceof Headers) {
    yield* headers.entries();
    return;
  }
  if (Array.isArray(headers)) {
    for (const [name, value] of headers as ReadonlyArray<readonly [string, string | null | undefined]>) {
      if (value !== undefined) yield [name, value];
    }
    return;
  }
  for (const [name, raw] of Object.entries(headers as Record<string, string | readonly string[] | null | undefined>)) {
    const values = Array.isArray(raw) ? raw : [raw];
    let cleared = false;
    for (const value of values as Array<string | null | undefined>) {
      if (value === undefined) continue;
      if (!cleared) {
        cleared = true;
        yield [name, null];
      }
      yield [name, value];
    }
  }
}

/**
 * Merges header sources left to right the way the Stainless SDKs do: names compare
 * case-insensitively, a later source replaces a name, and `null` removes it and
 * remembers that it was removed on purpose.
 */
export const buildHeaders = (sources: readonly HeadersLike[]): NullableHeaders => {
  const values = new Headers();
  const nulls = new Set<string>();
  for (const source of sources) {
    const seen = new Set<string>();
    for (const [name, value] of iterate(source)) {
      if (!HTTP_TOKEN.test(name)) throw new TypeError(`Header name must be a valid HTTP token ["${name}"]`);
      const lower = name.toLowerCase();
      if (!seen.has(lower)) {
        values.delete(lower);
        seen.add(lower);
      }
      if (value === null) {
        values.delete(lower);
        nulls.add(lower);
      } else {
        values.append(lower, value);
        nulls.delete(lower);
      }
    }
  }
  return { [NULLABLE]: true, values, nulls };
};

