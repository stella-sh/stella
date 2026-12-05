export const APP_SIGN_IN_PAGE_PATH = "/sign-in" as const;
export const APP_SIGN_IN_REQUEST_PARAM = "app" as const;
/** In the fragment (`#launch=<secret>`): never sent to a server, so it stays out of logs and Referer. */
export const APP_SIGN_IN_LAUNCH_PARAM = "launch" as const;
export const APP_SIGN_IN_LAUNCH_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const APP_SIGN_IN_LINK_HOST = "sign-in" as const;

export const APP_SIGN_IN_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

// Crockford base32: no I, L, O or U, so a code read off the screen types back the same.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;

export const newAppSignInCode = (randomBytes: (count: number) => Uint8Array): string =>
  Array.from(randomBytes(CODE_LENGTH), (byte) => CODE_ALPHABET[byte & 31]).join("");

export const normalizeAppSignInCode = (raw: string): string | null => {
  const code = raw
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (code.length !== CODE_LENGTH) return null;
  for (const char of code) if (!CODE_ALPHABET.includes(char)) return null;
  return code;
};

export const formatAppSignInCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

export const appSignInLink = (protocol: string, handback: { requestId: string; code: string }): string =>
  `${protocol}://${APP_SIGN_IN_LINK_HOST}?${new URLSearchParams({ request: handback.requestId, code: handback.code })}`;

export type AppSignInHandback = { requestId: string; code: string };

export const parseAppSignInLink = (raw: string, protocol = "stella"): AppSignInHandback | null => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol.toLowerCase() !== `${protocol.toLowerCase()}:`) return null;
  const host = url.hostname || url.pathname.replace(/^\/+/, "").split("/")[0];
  if (host?.toLowerCase() !== APP_SIGN_IN_LINK_HOST) return null;
  const requestId = url.searchParams.get("request")?.trim() ?? "";
  const code = normalizeAppSignInCode(url.searchParams.get("code") ?? "");
  return code && APP_SIGN_IN_REQUEST_ID_PATTERN.test(requestId) ? { requestId, code } : null;
};

export const readAppSignInInput = (
  raw: string,
  protocol = "stella",
): { requestId: string | null; code: string } | null => {
  const link = parseAppSignInLink(raw, protocol);
  if (link) return link;
  const code = normalizeAppSignInCode(raw);
  return code ? { requestId: null, code } : null;
};
