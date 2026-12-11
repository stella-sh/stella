// Signing an app in through the user's own browser: the app starts a request, the website signs the
// person in (Google, Apple or an email link) and approves it, and the browser hands a short code back
// to the app on `stella://sign-in`. The app claims the session with that code plus a secret only it
// holds, so neither the code (shown on screen, typed by hand when the link doesn't open the app) nor
// the request id (in the page address) is enough on its own. Approving takes the launch secret the app
// put in the address's fragment, so only the browser the app opened can approve its request.

/** The website page the app opens, with the request id in `APP_SIGN_IN_REQUEST_PARAM`. */
export const APP_SIGN_IN_PAGE_PATH = "/sign-in" as const;
export const APP_SIGN_IN_REQUEST_PARAM = "app" as const;
/** In the fragment (`#launch=<secret>`): never sent to a server, so it stays out of logs and Referer. */
export const APP_SIGN_IN_LAUNCH_PARAM = "launch" as const;
export const APP_SIGN_IN_LAUNCH_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** `stella://sign-in?request=<id>&code=<code>` */
export const APP_SIGN_IN_LINK_HOST = "sign-in" as const;

export const APP_SIGN_IN_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

// Crockford base32: no I, L, O or U, so a code read off the screen types back the same.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;

export const newAppSignInCode = (randomBytes: (count: number) => Uint8Array): string =>
  Array.from(randomBytes(CODE_LENGTH), (byte) => CODE_ALPHABET[byte & 31]).join("");

/** A code as typed or pasted (any case, spaces or dashes, look-alike letters) in canonical form, or null. */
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

/** A `<protocol>://sign-in` link, or null for anything else. */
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

/** What a person pastes into the app: the whole link, or only the code (then for the newest request). */
export const readAppSignInInput = (
  raw: string,
  protocol = "stella",
): { requestId: string | null; code: string } | null => {
  const link = parseAppSignInLink(raw, protocol);
  if (link) return link;
  const code = normalizeAppSignInCode(raw);
  return code ? { requestId: null, code } : null;
};
