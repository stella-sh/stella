import { SUPPORTED_LOCALES } from "../../../../contracts/locales.ts";

const REGIONAL = ["en-US", "en-GB", "en-AU", "en-CA", "en-IN", "en-IE", "en-NZ", "en-ZA", "en-SG", "de-AT", "de-CH", "fr-CA", "fr-BE", "fr-CH", "es-MX", "es-US", "es-419", "es-AR", "pt-BR", "pt-PT", "it-CH", "nl-BE", "zh-HK", "zh-TW", "zh-CN", "sv-FI", "ar-EG", "ar-SA", "ko-KR", "ja-JP", "hi-IN"];
const LOCALES = [...new Set([...SUPPORTED_LOCALES, ...REGIONAL])];

type Opts = Record<string, string>;
const DATES: Opts[] = [
  {},
  { month: "short", day: "numeric" },
  { month: "long", day: "numeric" },
  { weekday: "short", month: "short", day: "numeric" },
  { weekday: "long", month: "long", day: "numeric" },
  { month: "short", day: "numeric", year: "numeric" },
  { month: "long", day: "numeric", year: "numeric" },
  { weekday: "short", month: "short", day: "numeric", year: "numeric" },
  { weekday: "long", month: "long", day: "numeric", year: "numeric" },
  { weekday: "short" },
  { weekday: "long" },
  { year: "numeric", month: "numeric", day: "numeric" },
  { year: "numeric", month: "2-digit", day: "2-digit" },
  { month: "short", year: "numeric" },
  { month: "long", year: "numeric" },
  { month: "long" },
  { month: "short" },
  { month: "numeric", day: "numeric" },
  { year: "numeric" },
];
const TIMES: Opts[] = [
  { hour: "numeric", minute: "2-digit" },
  { hour: "numeric", minute: "2-digit", second: "2-digit" },
  { hour: "numeric", minute: "numeric", second: "numeric" },
  { hour: "numeric" },
  { hour: "2-digit", minute: "2-digit" },
];
const CYCLES: (Opts | null)[] = [null, { hc: "h12" }, { hc: "h23" }];
const ORDER = ["dateStyle", "timeStyle", "weekday", "year", "month", "day", "hour", "minute", "second", "hc"];
const keyOf = (o: Opts) => ORDER.filter((k) => o[k] !== undefined).map((k) => `${k}=${o[k]}`).join(",");

const sets: Opts[] = [];
for (const d of DATES) {
  if (Object.keys(d).length) sets.push(d);
  for (const t of TIMES) for (const c of CYCLES) sets.push({ ...d, ...t, ...(c ?? {}) });
}
for (const ds of ["full", "long", "medium", "short"]) {
  sets.push({ dateStyle: ds });
  for (const ts of ["medium", "short"]) for (const c of CYCLES) sets.push({ dateStyle: ds, timeStyle: ts, ...(c ?? {}) });
}
for (const ts of ["medium", "short"]) for (const c of CYCLES) sets.push({ timeStyle: ts, ...(c ?? {}) });

const AT = Date.UTC(2026, 8, 5, 21, 4, 7);
const AFTERNOON = Date.UTC(2026, 8, 5, 15, 4, 7);
const MORNING = Date.UTC(2026, 8, 5, 9, 4, 7);
const quote = (s: string) => (/[A-Za-z']/.test(s) ? `'${s.replace(/'/g, "''")}'` : s);
const intlOpts = (o: Opts): Intl.DateTimeFormatOptions => {
  const { hc, ...rest } = o;
  return { timeZone: "UTC", ...rest, ...(hc ? { hourCycle: hc as "h12" | "h23" } : {}) } as Intl.DateTimeFormatOptions;
};
const partOf = (locale: string, opts: Intl.DateTimeFormatOptions, at: number, type: string) => new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...opts }).formatToParts(at).find((p) => p.type === type)?.value;

function patternFor(locale: string, o: Opts): string | null {
  const fmt = new Intl.DateTimeFormat(locale, intlOpts(o));
  const resolved = fmt.resolvedOptions();
  if (!["gregory", "buddhist"].includes(resolved.calendar ?? "") || resolved.numberingSystem !== "latn") return null;
  const parts = fmt.formatToParts(AT);
  const morningHour = fmt.formatToParts(MORNING).find((p) => p.type === "hour")?.value ?? "";
  const hasDay = parts.some((p) => p.type === "day");
  const pmA = fmt.formatToParts(AFTERNOON).find((p) => p.type === "dayPeriod")?.value;
  const amA = fmt.formatToParts(MORNING).find((p) => p.type === "dayPeriod")?.value;
  let out = "";
  for (const p of parts) {
    const v = p.value;
    switch (p.type) {
      case "literal": out += quote(v); break;
      case "year": out += v.length === 2 ? "yy" : "y"; break;
      case "day": out += v.length === 2 ? "dd" : "d"; break;
      case "minute": out += v.length === 2 ? "mm" : "m"; break;
      case "second": out += v.length === 2 ? "ss" : "s"; break;
      case "hour": {
        const c = resolved.hourCycle === "h11" ? "K" : resolved.hourCycle === "h12" ? "h" : resolved.hourCycle === "h24" ? "k" : "H";
        out += morningHour.length === 2 ? c + c : c;
        break;
      }
      case "dayPeriod": {
        const flexible = pmA !== undefined && pmA !== v;
        out += flexible || (amA !== undefined && amA === pmA) ? "B" : "a";
        break;
      }
      case "month": {
        if (/^\d+$/.test(v)) { out += v.length === 2 ? "MM" : "M"; break; }
        const fmtCtx = (w: string) => partOf(locale, { month: w, day: "numeric" } as Intl.DateTimeFormatOptions, AT, "month");
        const alone = (w: string) => partOf(locale, { month: w } as Intl.DateTimeFormatOptions, AT, "month");
        const width = ["long", "short", "narrow"].find((w) => v === (hasDay ? fmtCtx(w) : alone(w))) ?? ["long", "short", "narrow"].find((w) => v === fmtCtx(w) || v === alone(w));
        if (!width) return null;
        const n = width === "long" ? 4 : width === "short" ? 3 : 5;
        out += (hasDay ? "M" : "L").repeat(n);
        break;
      }
      case "weekday": {
        const width = ["long", "short", "narrow"].find((w) => v === partOf(locale, { weekday: w } as Intl.DateTimeFormatOptions, AT, "weekday"));
        if (!width) return null;
        out += "E".repeat(width === "long" ? 4 : width === "short" ? 3 : 5);
        break;
      }
      case "era": out += "G"; break;
      default: return null;
    }
  }
  return out;
}

const buddhist = LOCALES.filter((l) => new Intl.DateTimeFormat(l).resolvedOptions().calendar === "buddhist");
const pool: string[] = [];
const poolIndex = new Map<string, number>();
const rows: string[] = [];
for (const locale of LOCALES) {
  const idx = sets.map((o) => {
    const p = patternFor(locale, o);
    if (p === null) return 65535;
    if (!poolIndex.has(p)) { poolIndex.set(p, pool.length); pool.push(p); }
    return poolIndex.get(p)!;
  });
  rows.push(`    (${JSON.stringify(locale)}, &[${idx.join(", ")}]),`);
}
const out = `// @generated by gen/intl-dates.ts: ICU's resolved Intl.DateTimeFormat patterns for the option sets the app uses.

pub(super) static OPTION_SETS: &[&str] = &[
${sets.map((o) => `    ${JSON.stringify(keyOf(o))},`).join("\n")}
];

pub(super) static BUDDHIST_LOCALES: &[&str] = &[${buddhist.map((l) => JSON.stringify(l)).join(", ")}];

pub(super) static PATTERNS: &[&str] = &[
${pool.map((p) => `    ${JSON.stringify(p)},`).join("\n")}
];

pub(super) static LOCALE_PATTERNS: &[(&str, &[u16])] = &[
${rows.join("\n")}
];
`;
await Bun.write(new URL("../src/intl_dates.rs", import.meta.url), out);
console.log(LOCALES.length, sets.length, pool.length);