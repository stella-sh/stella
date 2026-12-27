import { SECRET_REDACTION_MARK } from "./secret-redaction.js";

export const SECURE_COMMAND_PLACEHOLDER = "{{secret}}";

export const SECURE_COMMAND_VALUE_ENV = "STELLA_SECURE_VALUE";

type QuoteState = "unquoted" | "double" | "single";

const POSIX_REFERENCE: Record<QuoteState, string> = {
  unquoted: `"$${SECURE_COMMAND_VALUE_ENV}"`,
  double: `$${SECURE_COMMAND_VALUE_ENV}`,
  single: `'"$${SECURE_COMMAND_VALUE_ENV}"'`,
};

type Context = "unquoted" | "double" | "single" | "substitution" | "paren" | "backtick";

const quoteStateOf = (context: Context): QuoteState =>
  context === "double" || context === "single" ? context : "unquoted";

export type ResolvedSecureCommand =
  | Readonly<{ ok: true; command: string }>
  | Readonly<{ ok: false; error: string }>;

export const resolveSecureCommand = (
  command: string,
  placeholder?: string,
): ResolvedSecureCommand => {
  const marker = placeholder || SECURE_COMMAND_PLACEHOLDER;
  if (!command.includes(marker)) {
    return {
      ok: false,
      error: `The command has no ${marker} where the value should go.`,
    };
  }
  const stack: Context[] = ["unquoted"];
  const top = (): Context => stack[stack.length - 1]!;
  let output = "";
  let index = 0;
  while (index < command.length) {
    const context = top();
    if (command.startsWith(marker, index)) {
      output += POSIX_REFERENCE[quoteStateOf(context)];
      index += marker.length;
      continue;
    }
    const character = command[index]!;
    if (context !== "single" && character === "\\" && index + 1 < command.length) {
      output += character + command[index + 1];
      index += 2;
      continue;
    }
    if (context === "single") {
      if (character === "'") stack.pop();
    } else if (character === "$" && command[index + 1] === "(") {
      stack.push("substitution");
      output += "$(";
      index += 2;
      continue;
    } else if (character === "`") {
      if (context === "backtick") stack.pop();
      else stack.push("backtick");
    } else if (context === "double") {
      if (character === '"') stack.pop();
    } else if (character === "'") {
      stack.push("single");
    } else if (character === '"') {
      stack.push("double");
    } else if (character === "(" && context !== "unquoted") {
      stack.push("paren");
    } else if (character === ")" && (context === "substitution" || context === "paren")) {
      stack.pop();
    }
    output += character;
    index += 1;
  }
  if (stack.length !== 1) {
    const open = top();
    const what =
      open === "single" || open === "double"
        ? `${open} quotes are unbalanced`
        : open === "backtick"
          ? "backticks are unbalanced"
          : "brackets are unbalanced";
    return {
      ok: false,
      error: `That command's ${what}, so ${marker} could not be placed where it would expand. Fix the quoting, or leave ${marker} outside quotes.`,
    };
  }
  return { ok: true, command: output };
};

/** Only the value injected into this process can mask its echo. Decode streams separately so
 * interleaved writes can't split a match; keep enough lookahead to redact before clipping. */
export const createSecureCommandOutput = (value: string, limit: number) => {
  const capacity = limit + value.length;
  let stdout = "";
  let stderr = "";
  const scrub = (text: string) => {
    if (!value) return text.slice(0, limit);
    let masked = "";
    let start = 0;
    while (start < limit) {
      const match = text.indexOf(value, start);
      if (match < 0 || match >= limit) break;
      masked += text.slice(start, match) + SECRET_REDACTION_MARK;
      start = match + value.length;
    }
    return masked + text.slice(start, limit);
  };
  return {
    stdout(chunk: string) {
      if (stdout.length < capacity) stdout += chunk.slice(0, capacity - stdout.length);
    },
    stderr(chunk: string) {
      if (stderr.length < capacity) stderr += chunk.slice(0, capacity - stderr.length);
    },
    read: () => [scrub(stdout), scrub(stderr)]
      .filter(Boolean).join("\n").slice(0, limit),
  };
};
