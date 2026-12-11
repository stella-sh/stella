/**
 * Other people's words made inert before Stella reads them, so quoting them in her chat (Markdown) can't produce a
 * link, an image fetch or an OS open. Link and image syntax becomes plain text; any token carrying a scheme other than
 * http(s)/mailto, a UNC path or a drive path goes in a code span, which stays visible and never links. Plain http(s)
 * and mailto URLs are left as they are.
 */

const SAFE_URL = /^(?:https?:\/\/[^\s\\]+|mailto:[^\s\\]+)$/iu;
const SCHEME = /(?:^|[^A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,31}:(?=[^\s:])/u;
const DRIVE_PATH = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/u;
const UNC_PATH = /\\\\|^[(["'<]*\/\/[^\s/]/u;
const OPENERS = /^[([{"'<*_~]+/u;
const CLOSERS = /[)\]}"'>*_~.,;:!?]+$/u;

const codeSpan = (token: string): string => {
  const longest = Math.max(0, ...[...token.matchAll(/`+/gu)].map((run) => run[0].length));
  const ticks = "`".repeat(longest + 1);
  const pad = token.startsWith("`") || token.endsWith("`") ? " " : "";
  return `${ticks}${pad}${token}${pad}${ticks}`;
};

const CODE_SPAN = /^(`+)[^`]+\1$/u;

const inertToken = (token: string): string => {
  const core = token.replace(OPENERS, "").replace(CLOSERS, "");
  if (SAFE_URL.test(core) || CODE_SPAN.test(core)) return token;
  return SCHEME.test(token) || DRIVE_PATH.test(token) || UNC_PATH.test(token) ? codeSpan(token) : token;
};

const destination = (raw: string): string => {
  const trimmed = raw.trim();
  const bracketed = /^<([^>]*)>/u.exec(trimmed);
  return (bracketed ? bracketed[1]! : trimmed.split(/\s+/u)[0] ?? "").trim();
};

export const inertText = (text: string): string => {
  const flat = text
    .replace(/!\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/gu, (_, alt: string, dest: string) => `${alt.trim() ? `${alt.trim()} ` : ""}(image: ${inertToken(destination(dest))})`)
    .replace(/\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/gu, (_, label: string, dest: string) => {
      const url = destination(dest);
      return label.trim() && label.trim() !== url ? `${label.trim()} (${inertToken(url)})` : inertToken(url);
    })
    .replace(/\]([(:[])/gu, "] $1")
    .replace(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/gu, "$1");
  return flat
    .split(/(\s+)/u)
    .map((part) => (part && !/^\s+$/u.test(part) ? inertToken(part) : part))
    .join("");
};