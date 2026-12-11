export const countNewlines = (text: string): number => {
  let n = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

/** UTF-8 length of a string (what a VM counts a program's size in), without TextEncoder (not every host has it). */
export const utf8Length = (text: string): number => {
  let n = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 2;
      i++;
    } else if (c >= 0x800) n += 2;
    else if (c >= 0x80) n += 1;
  }
  return n;
};

export const hashStep = (text: string, a = 0x811c9dc5, b = 0x01000193): [number, number] => {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return [a, b];
};

export type HeadMeasure = { bytes: number; lines: number; hash: readonly [number, number] };

export const measureHead = (text: string): HeadMeasure => ({ bytes: utf8Length(text), lines: countNewlines(text), hash: hashStep(text) });
