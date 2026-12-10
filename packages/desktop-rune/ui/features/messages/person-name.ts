import type { SocialPerson } from "@stella/contracts/backend/social";

const LOOKALIKES: Record<string, string> = {
  "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "|": "l", "!": "i", "$": "s", "@": "a",
  "а": "a", "е": "e", "ё": "e", "о": "o", "с": "c", "ѕ": "s", "т": "t", "і": "i", "ӏ": "l", "ι": "i", "α": "a", "ε": "e", "ο": "o", "τ": "t", "ʟ": "l", "ꜱ": "s", "ᴛ": "t", "ᴇ": "e", "ᴀ": "a",
};

/** A name folded for look-alike checks: compatibility forms, no accents, lower case, common look-alike letters mapped, everything else dropped. */
export function foldName(name: string): string {
  let out = "";
  for (const ch of name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()) {
    const mapped = LOOKALIKES[ch] ?? ch;
    if (/[a-z]/u.test(mapped)) out += mapped;
  }
  return out;
}

/** People named like Stella always show their @handle beside the name, so nobody can pass for her. */
export const looksLikeStella = (name: string): boolean => foldName(name).includes("stella");

/** The @handle to draw beside a person's name, or null when the name alone is safe. */
export const handleBesideName = (person: Pick<SocialPerson, "name" | "handle"> | undefined): string | null => (person && looksLikeStella(person.name) ? `@${person.handle}` : null);