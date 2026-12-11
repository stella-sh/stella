/** Why a sign-in through the person's own browser didn't finish; the app's UI words each one. */
export type BrowserSignInFailure =
  /** The backend didn't answer. */
  | "unreachable"
  /** The backend refused to start one, or isn't configured. */
  | "start_failed"
  /** The system wouldn't open the browser. */
  | "open_failed"
  /** The browser handed back a request this app didn't start, or one that has expired. */
  | "unknown_request"
  /** What was typed isn't a code, or the code doesn't match the request. */
  | "bad_code"
  /** The session couldn't be stored on this computer. */
  | "save_failed";

/** How a sign-in finished in the person's own browser ended, as the desktop app reports it to its UI. */
export type BrowserSignInResult = { ok: true } | { ok: false; reason: BrowserSignInFailure };
