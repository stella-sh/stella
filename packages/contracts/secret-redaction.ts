export const SECRET_REDACTION_MARK = "[REDACTED]";

const SKIP_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]|[\s\x00-\x1f\x7f]/g;

const TOKEN_PREFIX =
  "(?:sk-ant-|sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|xox[baprs]-|hf_|r8_|npm_|pypi-|glpat-|AIza|ya29\\.)";
const TOKEN_CHARS = "[A-Za-z0-9._~+/=-]";
const ANSI = "(?:\\x1b\\[[0-?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\))";
const LINE_BREAK = `(?:${ANSI}|\\r)*\\n[ \\t]*(?:[│┃|][ \\t]*)?(?:${ANSI})*`;
const WRAPPED_TOKEN_RE = new RegExp(
  `\\b${TOKEN_PREFIX}${TOKEN_CHARS}{16,}(?:${LINE_BREAK}${TOKEN_CHARS}{4,})+`,
  "g",
);

export const redactWrappedSecretTokens = (
  input: string,
  mask: (joined: string, match: string) => string = () => SECRET_REDACTION_MARK,
): string => {
  if (!input || !input.includes("\n")) return input;
  return input.replace(WRAPPED_TOKEN_RE, (match) =>
    mask(match.replace(SKIP_RE, "").replace(/[│┃|]/g, ""), match),
  );
};
