/** RFC 3986 encoding, as SigV4 canonicalization wants it. */
export const encodeRfc3986 = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// R2 keys are literal names, not URL paths. Validate the raw segment, then encode
// exactly once: a file named a%2Fb must travel as a%252Fb, never as a/b.
export const encodeR2PathSegment = (value: string, label: "bucket" | "key"): string => {
  if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    throw new Error(`R2 ${label} contains an unsafe path segment.`);
  }
  try {
    return encodeRfc3986(value);
  } catch {
    throw new Error(`R2 ${label} is not valid Unicode.`);
  }
};

export const encodeR2Key = (key: string): string =>
  key.split("/").map((segment) => encodeR2PathSegment(segment, "key")).join("/");
