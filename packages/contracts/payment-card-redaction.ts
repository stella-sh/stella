/**
 * Masks payment card numbers and security codes in text an agent reports or a tool returns, so a card a task handled
 * (one it made, read or typed) doesn't land in a report, a transcript or a model's context in full. Saved secure
 * values are already masked by their fingerprints (secret-redaction.ts); these are cards Stella never saw saved.
 *
 * A card number: 13 to 19 digits, alone or in groups split by single spaces or dashes, starting like a card network's
 * numbers (Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay, Maestro) and passing the Luhn check. Its last four
 * stay, so it can still be told apart. A security code: 3 or 4 digits right after a CVV/CVC/CSC/CID/"security code"
 * label, or right after a masked card number (past an expiry date, if one is there).
 */

const CARD_RE = /(?<![A-Za-z0-9_.])\d(?:[ -]?\d){12,18}(?![A-Za-z0-9_]|\.\d)/g;
const CODE_LABEL_RE =
  /\b(cvv2?|cvc2?|csc|cid|security[ _-]?code|card[ _-]?verification(?:[ _-]?(?:value|code|number))?|card[ _-]?code)\b(\s*(?:is|was)?\s*["'`]?\s*[:=]?\s*["'`]?\s*)(\d{3,4})(?![\d/])/gi;
const AFTER_CARD_RE =
  /^([\s,;·|•()-]*(?:(?:exp(?:iry|ires|iration)?(?:\s*date)?|valid\s*thru)?[\s:]*\d{1,2}\s*\/\s*\d{2,4}[\s,;·|•()-]*)?)(\d{3,4})(?![\d/])/i;

const CARD_PREFIX_RE = /^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5|4[4-9]|2)|35|3(?:0[0-5]|[689])|5[06-9]|6[0-9])/;

const luhnValid = (digits: string): boolean => {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
};

/** Whether `candidate` (digits, possibly split by single spaces or dashes) reads as a card number. */
export const looksLikeCardNumber = (candidate: string): boolean => {
  const groups = candidate.split(/[ -]/);
  if (groups.length > 1 && (new Set(candidate.replace(/\d/g, "")).size > 1 || groups.some((group) => group.length < 3 || group.length > 6))) {
    return false;
  }
  const digits = candidate.replace(/\D/g, "");
  return digits.length >= 13 && digits.length <= 19 && CARD_PREFIX_RE.test(digits) && !/^(\d)\1+$/.test(digits) && !PUBLIC_TEST_CARDS.has(digits) && luhnValid(digits);
};

/** Public test numbers (Stripe's and the classic network ones) that code, docs and test fixtures quote: not anyone's card. */
const PUBLIC_TEST_CARDS = new Set([
  "4242424242424242", "4000056655665556", "4111111111111111", "4012888888881881", "4000000000000002", "4000000000009995",
  "4000002500003155", "4000000000003220", "5555555555554444", "2223003122003222", "5200828282828210", "5105105105105100",
  "378282246310005", "371449635398431", "6011111111111117", "6011000990139424", "6011981111111113", "3056930009020004",
  "36227206271667", "3566002020360505", "6200000000000005", "6555900000604105",
]);

const QUICK_DIGITS_RE = /\d{3}/;

export const redactPaymentCards = (
  input: string,
  keep?: (value: string) => boolean,
): string => {
  if (!input || !QUICK_DIGITS_RE.test(input)) return input;
  let out = "";
  let cursor = 0;
  for (const match of input.matchAll(CARD_RE)) {
    const start = match.index ?? 0;
    if (start < cursor || !looksLikeCardNumber(match[0]) || keep?.(match[0])) continue;
    const digits = match[0].replace(/\D/g, "");
    out += `${input.slice(cursor, start)}[card ending ${digits.slice(-4)}]`;
    cursor = start + match[0].length;
    const after = AFTER_CARD_RE.exec(input.slice(cursor));
    if (after) {
      out += `${after[1]}[security code]`;
      cursor += after[0].length;
    }
  }
  out += input.slice(cursor);
  return out.replace(CODE_LABEL_RE, (match, label: string, between: string, code: string) =>
    keep?.(code) ? match : `${label}${between}[security code]`,
  );
};