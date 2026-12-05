const OPENER = /^\/\/ @input: ([A-Za-z_$][\w$]*) <<'([A-Za-z_$][\w$]*)'$/;

export type ParsedInputBlocks =
  | {
      readonly ok: true;
      readonly code: string;
      readonly inputs: Readonly<Record<string, string>> | undefined;
      readonly collision: { readonly line: number; readonly opener: number } | undefined;
    }
  | { readonly ok: false; readonly error: string };

const stripCR = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line);

export const parseInputBlocks = (source: string): ParsedInputBlocks => {
  if (!source.includes("// @input: ")) {
    return { ok: true, code: source, inputs: undefined, collision: undefined };
  }
  const lines = source.split("\n");
  const inputs = new Map<string, string>();
  const openers: { tag: string; index: number }[] = [];
  const program: string[] = [];
  let started = false;
  for (let index = 0; index < lines.length; index++) {
    const match = OPENER.exec(stripCR(lines[index]!));
    const close = match
      ? lines.findIndex((line, at) => at > index && stripCR(line) === match[2])
      : -1;
    if (!match || (close === -1 && started)) {
      if (lines[index]!.trim() !== "") started = true;
      program.push(lines[index]!);
      continue;
    }
    const name = match[1]!;
    const tag = match[2]!;
    if (inputs.has(name)) {
      return { ok: false, error: `SyntaxError: duplicate input block name "${name}" (line ${index + 1})` };
    }
    if (close === -1) {
      return { ok: false, error: `SyntaxError: input block "${name}" has no closing ${tag} line (line ${index + 1})` };
    }
    inputs.set(name, stripCR(lines.slice(index + 1, close).join("\n")));
    openers.push({ tag, index });
    program.push(...Array.from({ length: close - index + 1 }, () => ""));
    index = close;
  }
  let collision: { line: number; opener: number } | undefined;
  for (let index = 0; index < program.length && !collision; index++) {
    const line = stripCR(program[index]!);
    const opener = [...openers].reverse().find((item) => item.tag === line && item.index < index);
    if (opener) collision = { line: index + 1, opener: opener.index + 1 };
  }
  return {
    ok: true,
    code: program.join("\n"),
    inputs: inputs.size > 0 ? Object.fromEntries(inputs) : undefined,
    collision,
  };
};

export const inputBlockCollisionHint = (
  collision: { line: number; opener: number } | undefined,
): string =>
  collision
    ? `Line ${collision.line} equals the tag of the input block opened at line ${collision.opener}; if the block ended early there, pick a tag the text doesn't contain.`
    : "";
