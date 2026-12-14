import { viewDriveHrefPath } from "./links";

/** Only a versioned first line opts a saved view into the Rune sandbox. */
export function isRuneViewSource(source: string): boolean {
  return /^\uFEFF?\/\/ @stella\/rune 1[ \t]*(?:\r?\n|$)/u.test(source);
}

/** Only a literal second-line directive selects a game. Don't search code, strings or comments for pins. */
export function isRuneGameSource(source: string): boolean {
  return /^\/\/ @stella\/rune 1\r?\n\/\/ @rune\/game(?: gzip)?(?:\r?\n|$)/u.test(source);
}

/** Also catches a malformed directive, so it can't silently become an ordinary cover. */
export function hasRuneGameDirective(source: string): boolean {
  return isRuneViewSource(source) && /^[^\n]*\n[ \t]*\/\/[ \t]*@rune\/game\b/iu.test(source);
}

export type RuneGameBundle = { path: string; sha256: string };
const GAME_PIN = /^\/\/ @stella\/rune 1\r?\n\/\/ @rune\/game sha256:([0-9A-Fa-f]{64}) (stella:\/\/drive\/(?!\/)[^\s"'<>?#]+)(?:\r?\n|$)/u;

/** An offline game is a normal Rune cover plus an immutable, private Drive JS module. */
export function runeGameBundle(source: string): RuneGameBundle | null {
  const pin = GAME_PIN.exec(source);
  if (!pin || /%2f|\/$/iu.test(pin[2]!)) return null;
  // Ordinary Drive links can recover a malformed escape as a literal file name;
  // a pin must unambiguously name one URL-encoded file.
  try {
    decodeURIComponent(pin[2]!);
  } catch {
    return null;
  }
  const path = viewDriveHrefPath(pin[2]);
  if (!path || path.split("/").some((part) => part.startsWith(".")) || !/\.js$/iu.test(path)) return null;
  return { path, sha256: pin[1]!.toLowerCase() };
}
