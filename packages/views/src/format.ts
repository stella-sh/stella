let locale: string | null = null;

export const viewLocale = (): string => {
  if (locale !== null) return locale;
  try {
    locale = Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
  } catch {
    locale = "en-US";
  }
  return locale;
};

const EURO = "AT BE CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK AD MC SM VA ME XK";
const CURRENCY_OF_REGION: Record<string, string> = {
  US: "USD", GB: "GBP", JP: "JPY", CN: "CNY", IN: "INR", CA: "CAD", AU: "AUD", NZ: "NZD", CH: "CHF", LI: "CHF",
  SE: "SEK", NO: "NOK", DK: "DKK", IS: "ISK", PL: "PLN", CZ: "CZK", HU: "HUF", RO: "RON", BG: "BGN", RS: "RSD",
  UA: "UAH", RU: "RUB", TR: "TRY", IL: "ILS", AE: "AED", SA: "SAR", QA: "QAR", KW: "KWD", EG: "EGP", MA: "MAD",
  ZA: "ZAR", NG: "NGN", KE: "KES", GH: "GHS", BR: "BRL", MX: "MXN", AR: "ARS", CL: "CLP", CO: "COP", PE: "PEN",
  KR: "KRW", SG: "SGD", HK: "HKD", TW: "TWD", TH: "THB", ID: "IDR", MY: "MYR", PH: "PHP", VN: "VND", PK: "PKR",
  BD: "BDT", LK: "LKR", NP: "NPR",
};
for (const region of EURO.split(" ")) CURRENCY_OF_REGION[region] = "EUR";

const regions = new Map<string, string | null>();
const regionOf = (locale: string): string | null => {
  let region = regions.get(locale);
  if (region === undefined) regions.set(locale, (region = readRegion(locale)));
  return region;
};

const readRegion = (locale: string): string | null => {
  try {
    const Locale = (Intl as { Locale?: new (tag: string) => { maximize(): { region?: string } } }).Locale;
    const region = Locale ? new Locale(locale).maximize().region : undefined;
    if (region) return region.toUpperCase();
  } catch {
    // An engine without Intl.Locale: read the tag.
  }
  return /[-_]([A-Za-z]{2})(?:[-_]|$)/u.exec(locale)?.[1]?.toUpperCase() ?? null;
};

export const localCurrency = (locale = viewLocale()): string => CURRENCY_OF_REGION[regionOf(locale) ?? ""] ?? "USD";

const currencyCode = (currency: unknown, locale: string): string => {
  if (typeof currency === "string") {
    const len = currency.length;
    if (len === 3) {
      const c0 = currency.charCodeAt(0);
      const c1 = currency.charCodeAt(1);
      const c2 = currency.charCodeAt(2);
      if (c0 >= 65 && c0 <= 90 && c1 >= 65 && c1 <= 90 && c2 >= 65 && c2 <= 90) return currency;
    }
    const t = currency.trim();
    if (/^[A-Za-z]{3}$/u.test(t)) return t.toUpperCase();
  }
  return localCurrency(locale);
};

const numberFormats = new Map<string, Intl.NumberFormat | null>();
const getNumFmt = (locale: string, maxFrac: number): Intl.NumberFormat | null => {
  const key = `f${maxFrac}|${locale}`;
  let made = numberFormats.get(key);
  if (made === undefined) {
    try {
      made = new Intl.NumberFormat(locale, { maximumFractionDigits: maxFrac });
    } catch {
      made = null;
    }
    numberFormats.set(key, made);
  }
  return made;
};
const getCurFmt = (locale: string, code: string, narrow: boolean): Intl.NumberFormat | null => {
  const key = `${narrow ? "cn|" : "cs|"}${locale}|${code}`;
  let made = numberFormats.get(key);
  if (made === undefined) {
    try {
      made = new Intl.NumberFormat(locale, narrow ? { style: "currency", currency: code, currencyDisplay: "narrowSymbol" } : { style: "currency", currency: code });
    } catch {
      made = null;
    }
    numberFormats.set(key, made);
  }
  return made;
};

let lastNum2Loc = "";
let lastNum2Fmt: Intl.NumberFormat | null = null;
let lastPctLoc = "";
let lastPctFmt: Intl.NumberFormat | null = null;
let lastCurLoc = "";
let lastCurCode = "";
let lastCurFmt: Intl.NumberFormat | null = null;

const fastNum2 = (locale: string): Intl.NumberFormat | null => {
  if (locale === lastNum2Loc) return lastNum2Fmt;
  lastNum2Loc = locale;
  return (lastNum2Fmt = getNumFmt(locale, 2));
};
const fastPct = (locale: string): Intl.NumberFormat | null => {
  if (locale === lastPctLoc) return lastPctFmt;
  lastPctLoc = locale;
  return (lastPctFmt = getNumFmt(locale, 1));
};
const fastCur = (locale: string, code: string): Intl.NumberFormat | null => {
  if (locale === lastCurLoc && code === lastCurCode) return lastCurFmt;
  lastCurLoc = locale;
  lastCurCode = code;
  return (lastCurFmt = getCurFmt(locale, code, false));
};

const plain = (v: number, digits: number) => String(Math.round(v * 10 ** digits) / 10 ** digits);

const currencyPartsCache = new Map<string, { symbol: string; before: boolean }>();

function currencyParts(code: string, locale: string): { symbol: string; before: boolean } {
  const key = `${locale}|${code}`;
  const cached = currencyPartsCache.get(key);
  if (cached) return cached;
  const format = getCurFmt(locale, code, true) ?? getCurFmt(locale, code, false);
  let result: { symbol: string; before: boolean } | null = null;
  try {
    const parts = format?.formatToParts(1) ?? [];
    const at = parts.findIndex((p) => p.type === "currency");
    const integer = parts.findIndex((p) => p.type === "integer");
    if (at >= 0) result = { symbol: parts[at]!.value, before: at < integer };
  } catch {
    // formatToParts missing: fall through to the code.
  }
  result ??= { symbol: code === "USD" ? "$" : code === "EUR" ? "€" : code === "GBP" ? "£" : `${code} `, before: true };
  currencyPartsCache.set(key, result);
  return result;
}

const withCurrency = (text: string, code: string, locale: string) => {
  const { symbol, before } = currencyParts(code, locale);
  if (text.startsWith("-")) return before ? `-${symbol}${text.slice(1)}` : `${text} ${symbol}`;
  return before ? `${symbol}${text}` : `${text} ${symbol}`;
};

function formatValueFast(v: unknown, format: string | undefined, currency: unknown, locale: string): string {
  if (typeof v === "number" && Number.isFinite(v)) {
    if (format === "currency") {
      const code = currencyCode(currency, locale);
      return fastCur(locale, code)?.format(v) ?? withCurrency(plain(v, 2), code, locale);
    }
    if (format === "percent") return `${fastPct(locale)?.format(v * 100) ?? plain(v * 100, 1)}%`;
    if (format === "date") return formatDate(v, locale);
    return fastNum2(locale)?.format(v) ?? plain(v, 2);
  }
  if (format === "date" && typeof v === "string") return formatDate(v, locale);
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

export function formatValue(v: unknown, format: string | undefined, options?: { currency?: unknown; locale?: string }): string {
  return formatValueFast(v, format, options?.currency, options?.locale ?? viewLocale());
}

const utcDateFormats = new Map<string, Intl.DateTimeFormat>();
const dateDayCache = new Map<string, string>();

function formatDate(v: number | string, locale: string): string {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return typeof v === "string" ? v : String(v);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  const ckey = `${locale}|${y}-${m}-${day}`;
  const hit = dateDayCache.get(ckey);
  if (hit !== undefined) return hit;
  let out: string;
  try {
    let made = utcDateFormats.get(locale);
    if (!made) {
      made = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
      if (utcDateFormats.size > 64) utcDateFormats.clear();
      utcDateFormats.set(locale, made);
    }
    const utc = new Date(0);
    utc.setUTCFullYear(y, m, day);
    out = made.format(utc);
  } catch {
    out = d.toISOString().slice(0, 10);
  }
  if (dateDayCache.size > 1024) dateDayCache.clear();
  dateDayCache.set(ckey, out);
  return out;
}

export function formatAxis(v: number, format: string | undefined, options?: { currency?: unknown; locale?: string }): string {
  const locale = options?.locale ?? viewLocale();
  if (format === "percent") return `${fastPct(locale)?.format(v * 100) ?? plain(v * 100, 1)}%`;
  const abs = Math.abs(v);
  const [scaled, suffix] = abs >= 1e9 ? [v / 1e9, "B"] : abs >= 1e6 ? [v / 1e6, "M"] : abs >= 1e4 ? [v / 1e3, "k"] : [v, ""];
  const digits = suffix ? 1 : abs > 0 && abs < 1 ? 2 : abs < 10 ? 1 : 0;
  const text = (getNumFmt(locale, digits)?.format(scaled) ?? plain(scaled, digits)) + suffix;
  return format === "currency" ? withCurrency(text, currencyCode(options?.currency, locale), locale) : text;
}

const ASCII_EM = new Float64Array(128);
for (let c = 0; c < 128; c++) {
  const ch = String.fromCharCode(c);
  ASCII_EM[c] = /[0-9]/u.test(ch) ? 0.6 : /[\s.,:;'|!il()[\]]/u.test(ch) ? 0.3 : /[A-Z@%&#$mwMW]/u.test(ch) ? 0.7 : 0.55;
}

const EURO_SIGN = "€".charCodeAt(0);
const POUND_SIGN = "£".charCodeAt(0);
const YEN_SIGN = "¥".charCodeAt(0);
const RUPEE_SIGN = "₹".charCodeAt(0);
const NO_BREAK_SPACE = 0x00a0;
const NARROW_NO_BREAK_SPACE = 0x202f;
const HYPHEN = "-".charCodeAt(0);
const SLASH = "/".charCodeAt(0);
const EN_DASH = "–".charCodeAt(0);
const EM_DASH = "—".charCodeAt(0);

const charCodeEm = (code: number): number => {
  if (code < 128) return ASCII_EM[code]!;
  if (code === EURO_SIGN || code === POUND_SIGN || code === YEN_SIGN || code === RUPEE_SIGN) return 0.7;
  if (code === NO_BREAK_SPACE || code === NARROW_NO_BREAK_SPACE) return 0.3;
  return 0.55;
};

export function estimateTextWidth(text: string, size: number): number {
  let em = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      i++;
      em += 0.55;
    } else {
      em += charCodeEm(code);
    }
  }
  return em * size;
}

export type TableColumnSpec = { key: string; title: string; align?: "start" | "center" | "end"; width?: number | string; format?: string; currency?: string; sortable?: boolean };

const textOf = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

export function tableColumns(value: unknown): TableColumnSpec[] {
  if (!Array.isArray(value)) return [];
  const columns: TableColumnSpec[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const key = textOf(c.key) ?? "";
    const title = textOf(c.title) ?? textOf(c.label) ?? textOf(c.header) ?? key;
    columns.push({
      key,
      title,
      ...(c.align === "start" || c.align === "center" || c.align === "end" ? { align: c.align } : {}),
      ...(typeof c.width === "number" || typeof c.width === "string" ? { width: c.width } : {}),
      ...(typeof c.format === "string" ? { format: c.format } : {}),
      ...(typeof c.currency === "string" ? { currency: c.currency } : {}),
      ...(c.sortable === true ? { sortable: true } : {}),
    });
  }
  return columns;
}

export function tableCellText(row: Record<string, unknown>, column: TableColumnSpec, compact = false): string {
  const text = formatValueFast(row[column.key], column.format, column.currency, viewLocale());
  if (!compact || text.indexOf(" ") < 0) return text;
  return text.replace(/(\d) (?=[^\s\d])/gu, "$1\u00a0");
}

export type TableColumnLayout = { w: number; min: number; grow: number; compact: boolean };

export const TABLE_CELL_PAD_X = 12;

const SHARE_MIN = 48;
const blank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && (v.length === 0 || /^[\s\-–—/.?]*$|^n\/?a$/iu.test(v.trim())));
const numericText = (v: string) => v.length <= 24 && /^[^\p{L}\d]{0,3}\d/u.test(v.trim()) && (v.match(/\p{L}/gu)?.length ?? 0) <= 6;

const isAsciiAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigitCode = (c: number) => c >= 48 && c <= 57;

function maxPieceEm(text: string): number {
  let maxEm = 0;
  let curEm = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10) {
      if (curEm > maxEm) maxEm = curEm;
      curEm = 0;
      continue;
    }
    const em = code >= 0xd800 && code <= 0xdbff && i + 1 < len ? (i++, 0.55) : charCodeEm(code);
    curEm += em;
    if (code === HYPHEN || code === SLASH || code === EN_DASH || code === EM_DASH) {
      if (curEm > maxEm) maxEm = curEm;
      curEm = 0;
    }
  }
  return curEm > maxEm ? curEm : maxEm;
}

function twoLineEm(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  const at = new Float64Array(len + 1);
  let hasBreak = false;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === HYPHEN || code === SLASH || code === EN_DASH || code === EM_DASH) hasBreak = true;
    at[i + 1] = at[i]! + (code >= 0xd800 && code <= 0xdbff && i + 1 < len ? 0.55 : charCodeEm(code));
  }
  let trimStart = 0;
  while (trimStart < len && text.charCodeAt(trimStart) === 32) trimStart++;
  let trimEnd = len;
  while (trimEnd > trimStart && text.charCodeAt(trimEnd - 1) === 32) trimEnd--;
  let best = at[trimEnd]! - at[trimStart]!;
  if (!hasBreak) return best;
  const span = (from: number, to: number) => {
    while (from < to && text.charCodeAt(from) === 32) from++;
    while (to > from && text.charCodeAt(to - 1) === 32) to--;
    return at[to]! - at[from]!;
  };
  for (let i = 1; i < len; i++) {
    const before = text.charCodeAt(i - 1);
    let breaks = before === 32 || before === EN_DASH || before === EM_DASH;
    if (!breaks && (before === HYPHEN || before === SLASH) && i >= 2) {
      const prev = text.charCodeAt(i - 2);
      const next = text.charCodeAt(i);
      if (!isDigitCode(next) && (isAsciiAlnum(prev) || (prev >= 128 && /[\p{L}\d]/u.test(text[i - 2]!)))) breaks = true;
    }
    if (breaks) {
      const a = span(0, i);
      const b = span(i, len);
      const m = a > b ? a : b;
      if (m < best) best = m;
    }
  }
  return best;
}

export function tableLayout(columns: TableColumnSpec[], rows: Record<string, unknown>[], sizes: { head: number; body: number }): TableColumnLayout[] {
  const sampleLen = Math.min(rows.length, 200);
  const pad = TABLE_CELL_PAD_X * 2;
  const compact = new Array<boolean>(columns.length);
  for (let c = 0; c < columns.length; c++) {
    const column = columns[c]!;
    if (column.align === "end" || column.align === "center") {
      compact[c] = true;
      continue;
    }
    const key = column.key;
    let nonBlank = 0;
    let allNumeric = true;
    for (let r = 0; r < sampleLen; r++) {
      const v = rows[r]![key];
      if (blank(v)) continue;
      nonBlank++;
      if (typeof v !== "number" && !(typeof v === "string" && numericText(v))) {
        allNumeric = false;
        break;
      }
    }
    compact[c] = nonBlank > 0 && allNumeric;
  }
  const anyShare = columns.some((column) => typeof column.width === "string" && column.width.endsWith("fr"));
  const text = columns.findIndex((column, c) => column.width === undefined && !compact[c]);
  // The first text column takes the spare room; a table of only figures spreads it across its columns instead of opening a gap before the first.
  const flexible = anyShare ? -1 : text;
  const spread = !anyShare && text < 0;
  const grows = (column: TableColumnSpec, c: number) => (c === flexible || (spread && column.width === undefined) ? 1 : 0);
  return columns.map((column, c): TableColumnLayout => {
    const isCompact = compact[c]!;
    if (typeof column.width === "string" && column.width.endsWith("fr")) return { w: SHARE_MIN, min: SHARE_MIN, grow: Number.parseFloat(column.width) || 1, compact: isCompact };
    const given = typeof column.width === "number" && column.width > 0 ? column.width : undefined;
    if (given !== undefined && !isCompact) return { w: given, min: given, grow: grows(column, c), compact: false };
    const head = estimateTextWidth(column.title, sizes.head) + (column.sortable ? 18 : 0);
    let widest = head;
    let piece = head;
    const bodyMul = isCompact ? sizes.body * 1.1 : sizes.body;
    for (let r = 0; r < sampleLen; r++) {
      const value = tableCellText(rows[r]!, column, isCompact);
      const wVal = estimateTextWidth(value, bodyMul);
      if (wVal > widest) widest = wVal;
      const pVal = isCompact ? twoLineEm(value) * bodyMul : maxPieceEm(value) * sizes.body;
      if (pVal > piece) piece = pVal;
    }
    const fit = Math.min(320, Math.max(48, Math.ceil(widest) + pad));
    const w = given === undefined ? fit : Math.max(given, fit);
    const min = Math.min(w, isCompact ? Math.max(48, Math.ceil(piece) + pad) : Math.max(88, Math.min(200, Math.ceil(piece) + pad)));
    return { w, min, grow: grows(column, c), compact: isCompact };
  });
}

export function tableColumnWidths(layout: TableColumnLayout[], room: number): number[] {
  const widths = layout.map((column) => column.w);
  if (room <= 0) return widths;
  let spare = room - widths.reduce((a, b) => a + b, 0);
  if (spare >= 0) {
    const shares = layout.reduce((sum, column) => sum + column.grow, 0);
    return shares > 0 ? widths.map((w, c) => w + (spare * layout[c]!.grow) / shares) : widths;
  }
  for (const compactTurn of [false, true]) {
    const give = layout.map((column, c) => (column.compact === compactTurn ? widths[c]! - column.min : 0));
    const total = give.reduce((a, b) => a + b, 0);
    if (total <= 0) continue;
    const take = Math.min(-spare, total);
    for (let c = 0; c < widths.length; c++) widths[c] = widths[c]! - (take * give[c]!) / total;
    spare += take;
    if (spare >= 0) break;
  }
  return widths;
}
