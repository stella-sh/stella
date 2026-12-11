import {
  LEGACY_CHARACTER_REFERENCES,
  NAMED_CHARACTER_REFERENCES,
} from "./entity-data.js";

let namedReferences: Map<string, string> | null = null;
let legacyReferences: Set<string> | null = null;
const LONGEST_LEGACY_REFERENCE = 6;

const loadNamedReferences = (): Map<string, string> => {
  if (namedReferences) return namedReferences;
  const table = new Map<string, string>();
  for (const entry of NAMED_CHARACTER_REFERENCES.split(";")) {
    const separator = entry.indexOf(":");
    table.set(
      entry.slice(0, separator),
      String.fromCodePoint(
        ...entry
          .slice(separator + 1)
          .split(".")
          .map((codePoint) => parseInt(codePoint, 36)),
      ),
    );
  }
  namedReferences = table;
  legacyReferences = new Set(LEGACY_CHARACTER_REFERENCES.split(" "));
  return table;
};

const WINDOWS_1252_C1 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030,
  0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c,
  0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d,
  0x17e, 0x178,
];

const numericReference = (codePoint: number): string => {
  if (
    !Number.isFinite(codePoint) ||
    codePoint === 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return "�";
  }
  if (codePoint >= 0x80 && codePoint <= 0x9f) {
    return String.fromCharCode(WINDOWS_1252_C1[codePoint - 0x80]!);
  }
  return String.fromCodePoint(codePoint);
};

const COMMON_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  copy: "\u00a9",
};

const CHARACTER_REFERENCE =
  /&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([A-Za-z][A-Za-z0-9]{0,40})(;?))/g;

export const decodeCharacterReferences = (
  text: string,
  inAttribute = false,
): string => {
  if (!text.includes("&")) return text;
  return text.replace(
    CHARACTER_REFERENCE,
    (
      match: string,
      hex: string | undefined,
      decimal: string | undefined,
      name: string | undefined,
      semicolon: string,
      offset: number,
    ) => {
      if (hex) return numericReference(parseInt(hex, 16));
      if (decimal) return numericReference(parseInt(decimal, 10));
      if (!name) return match;
      if (semicolon) {
        const fast = Object.prototype.hasOwnProperty.call(COMMON_ENTITIES, name)
          ? COMMON_ENTITIES[name]
          : undefined;
        if (fast !== undefined) return fast;
      }
      const table = loadNamedReferences();
      if (semicolon) {
        const value = table.get(name);
        if (value !== undefined) return value;
      }
      for (
        let length = Math.min(name.length, LONGEST_LEGACY_REFERENCE);
        length >= 2;
        length -= 1
      ) {
        const candidate = name.slice(0, length);
        if (!legacyReferences!.has(candidate)) continue;
        if (inAttribute) {
          const next =
            length < name.length
              ? name[length]
              : semicolon || text[offset + match.length];
          if (next !== undefined && (next === "=" || /[A-Za-z0-9]/.test(next))) {
            return match;
          }
        }
        return table.get(candidate)! + name.slice(length) + semicolon;
      }
      return match;
    },
  );
};
