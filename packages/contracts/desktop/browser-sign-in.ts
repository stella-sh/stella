export type BrowserSignInFailure =
  | "unreachable"
  | "start_failed"
  | "open_failed"
  | "unknown_request"
  | "bad_code"
  | "save_failed"
  | "draft_copy";

export type BrowserSignInResult = { ok: true } | { ok: false; reason: BrowserSignInFailure };
