/**
 * Models write each `code` call as a fresh program (OpenCode's and Codex's code modes run every call that way), so
 * a later cell often declares `const result` again. In one REPL scope that is a SyntaxError before any of the cell
 * runs. Cells keep their bindings here, so a cell's top-level `const` and `let` declare with `var`, which a later
 * cell may declare again. Only declarations at the cell's top level change: never one inside a block, function,
 * string, template literal, comment or regular expression.
 */

const isIdentifierPartCode = (c: number): boolean =>
  (c >= 97 && c <= 122) || // a-z
  (c >= 65 && c <= 90) || // A-Z
  (c >= 48 && c <= 57) || // 0-9
  c === 95 || // _
  c === 36 || // $
  (c >= 0x80 && c <= 0xfffd);

const isDeclarationStartCode = (c: number): boolean =>
  (c >= 97 && c <= 122) ||
  (c >= 65 && c <= 90) ||
  c === 95 ||
  c === 36 ||
  c === 123 || // {
  c === 91 || // [
  (c >= 0x80 && c <= 0xfffd);

const isAsciiWhitespace = (c: number): boolean =>
  c === 32 ||
  c === 9 ||
  c === 10 ||
  c === 13 ||
  c === 11 ||
  c === 12 ||
  (c >= 0xa0 && /\s/.test(String.fromCharCode(c)));

const isAsciiAlpha = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90);

// After one of these, a `/` begins a regular expression rather than a division.
const REGEX_AFTER_CHAR = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

export const cellDeclarationsAsVar = (code: string): string => {
  if (!code.includes("const") && !code.includes("let")) return code;
  const edits: { at: number; length: number }[] = [];
  // Brace depth at which each open template literal's `${` began; the literal resumes when its `}` closes.
  const templates: number[] = [];
  let depth = 0;
  let lastSignificant = "";
  let lastWord = "";
  let i = 0;
  const n = code.length;

  const skipString = (quote: number) => {
    i++;
    while (i < n) {
      const c = code.charCodeAt(i);
      if (c === quote || c === 10) break;
      i += c === 92 ? 2 : 1;
    }
    i++;
  };
  // Reads template text up to its closing backtick, or up to a `${`, which hands back to code at a new depth.
  const readTemplate = () => {
    while (i < n) {
      const c = code.charCodeAt(i);
      if (c === 92) {
        i += 2;
        continue;
      }
      if (c === 96) {
        i++;
        return;
      }
      if (c === 36 && code.charCodeAt(i + 1) === 123) {
        i += 2;
        templates.push(depth);
        depth++;
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const c = code.charCodeAt(i);
    if (c === 47) {
      const next = code.charCodeAt(i + 1);
      if (next === 47) {
        const nl = code.indexOf("\n", i + 2);
        i = nl < 0 ? n : nl;
        continue;
      }
      if (next === 42) {
        const end = code.indexOf("*/", i + 2);
        i = end < 0 ? n : end + 2;
        continue;
      }
      if (REGEX_AFTER_CHAR.has(lastSignificant) || REGEX_AFTER_WORD.has(lastWord)) {
        i++;
        let inClass = false;
        while (i < n) {
          const rc = code.charCodeAt(i);
          if (rc === 10) break;
          if (rc === 92) {
            i += 2;
            continue;
          }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) break;
          i++;
        }
        i++;
        while (i < n && isAsciiAlpha(code.charCodeAt(i))) i++;
        lastSignificant = "/";
        lastWord = "";
        continue;
      }
      i++;
      lastSignificant = "/";
      lastWord = "";
      continue;
    }
    if (c === 39 || c === 34) {
      skipString(c);
      lastSignificant = c === 39 ? "'" : '"';
      lastWord = "";
      continue;
    }
    if (c === 96) {
      i++;
      readTemplate();
      lastSignificant = "`";
      lastWord = "";
      continue;
    }
    if (c === 123 || c === 40 || c === 91) {
      depth++;
      i++;
      lastSignificant = code[i - 1]!;
      lastWord = "";
      continue;
    }
    if (c === 125 || c === 41 || c === 93) {
      depth = Math.max(0, depth - 1);
      i++;
      if (c === 125 && templates.length > 0 && templates[templates.length - 1] === depth) {
        templates.pop();
        readTemplate();
        lastSignificant = "`";
      } else lastSignificant = code[i - 1]!;
      lastWord = "";
      continue;
    }
    if (isIdentifierPartCode(c)) {
      const start = i;
      i++;
      while (i < n && isIdentifierPartCode(code.charCodeAt(i))) i++;
      const wordLen = i - start;
      const word = code.slice(start, i);
      if (
        depth === 0 &&
        ((wordLen === 5 && word === "const") || (wordLen === 3 && word === "let"))
      ) {
        const beforeCode = start > 0 ? code.charCodeAt(start - 1) : 0;
        if (beforeCode !== 46 && !isIdentifierPartCode(beforeCode)) {
          let j = i;
          while (j < n && isAsciiWhitespace(code.charCodeAt(j))) j++;
          if (
            j > i &&
            j < n &&
            isDeclarationStartCode(code.charCodeAt(j)) &&
            !(wordLen === 3 && /^(in|of|instanceof)\b/.test(code.slice(j, j + 11)))
          ) {
            edits.push({ at: start, length: wordLen });
          }
        }
      }
      lastWord = word;
      lastSignificant = word[wordLen - 1]!;
      continue;
    }
    if (!isAsciiWhitespace(c)) {
      lastSignificant = code[i]!;
      lastWord = "";
    }
    i++;
  }

  if (edits.length === 0) return code;
  let out = "";
  let from = 0;
  for (const edit of edits) {
    out += `${code.slice(from, edit.at)}var`;
    from = edit.at + edit.length;
  }
  return out + code.slice(from);
};
