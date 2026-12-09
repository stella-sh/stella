import { N } from "./natives";
import type { IntlKind } from "../native";

const cache = new Map<string, number>();
const formatter = (kind: IntlKind, locales: unknown, options: unknown) => {
  const list = N.intl.canonicalize(locales === undefined ? [] : Array.isArray(locales) ? locales.map(String) : [String(locales)]);
  const key = `${kind}|${list.join(",")}|${JSON.stringify(options ?? {})}`;
  let h = cache.get(key);
  if (h === undefined) cache.set(key, (h = N.intl.create(kind, list, JSON.stringify(options ?? {}))));
  return h;
};
const parts = (flat: string[]) => { const out: Array<{ type: string; value: string }> = []; for (let i = 0; i < flat.length; i += 2) out.push({ type: flat[i]!, value: flat[i + 1]! }); return out; };
const time = (d?: Date | number) => (d === undefined ? Date.now() : typeof d === "number" ? d : d.getTime());
const base = (kind: IntlKind) => class {
  /** @internal */ readonly h: number;
  constructor(locales?: unknown, options?: unknown) { this.h = formatter(kind, locales, options); }
  resolvedOptions() { return JSON.parse(N.intl.resolved(this.h)); }
  static supportedLocalesOf(locales: string | string[]) { return N.intl.supported(kind, Array.isArray(locales) ? locales : [locales]); }
};
class DateTimeFormat extends base("DateTimeFormat") {
  /** @internal */ bound?: (d?: Date | number) => string;
  get format() { return (this.bound ??= (d?: Date | number) => N.intl.format(this.h, time(d), null)); }
  formatToParts(d?: Date | number) { return parts(N.intl.formatToParts(this.h, time(d), null)); }
  formatRange(a: Date | number, b: Date | number) { return N.intl.formatRange(this.h, time(a), time(b)); }
}
class NumberFormat extends base("NumberFormat") {
  /** @internal */ bound?: (n: number | bigint) => string;
  get format() { return (this.bound ??= (n: number | bigint) => N.intl.format(this.h, Number(n), null)); }
  formatToParts(n: number) { return parts(N.intl.formatToParts(this.h, n, null)); }
}
class RelativeTimeFormat extends base("RelativeTimeFormat") {
  format(v: number, unit: string) { return N.intl.format(this.h, v, unit); }
  formatToParts(v: number, unit: string) { return parts(N.intl.formatToParts(this.h, v, unit)); }
}
class PluralRules extends base("PluralRules") { select(n: number) { return N.intl.select(this.h, n); } }
class Collator extends base("Collator") {
  /** @internal */ bound?: (a: string, b: string) => number;
  get compare() { return (this.bound ??= (a: string, b: string) => N.intl.compare(this.h, String(a), String(b))); }
}
class ListFormat extends base("ListFormat") { format(items: Iterable<string>) { return N.intl.format(this.h, [...items].map(String), null); } }
class Segmenter extends base("Segmenter") {
  segment(text: string) {
    const b = N.intl.segment(this.h, text);
    const out: Array<{ segment: string; index: number; input: string }> = [];
    for (let i = 0; i + 1 < b.length; i++) out.push({ segment: text.slice(b[i]!, b[i + 1]!), index: b[i]!, input: text });
    return out;
  }
}
class Locale {
  readonly baseName: string; readonly language: string; readonly region?: string; readonly script?: string;
  constructor(tag: string) {
    this.baseName = N.intl.canonicalize([tag])[0] ?? tag;
    const [language, ...rest] = this.baseName.split("-");
    this.language = language!;
    this.script = rest.find((p) => p.length === 4);
    this.region = rest.find((p) => p.length === 2 || /^\d{3}$/.test(p));
  }
  toString() { return this.baseName; }
  maximize() { return this; }
  minimize() { return this; }
}
const cached = <T>(make: (l?: string | string[], o?: object) => T) => {
  const made = new Map<string, T>();
  return (l?: string | string[], o?: object): T => {
    const key = o === undefined ? String(l ?? "") : JSON.stringify([l ?? null, o]);
    let value = made.get(key);
    if (value === undefined) {
      if (made.size >= 64) made.clear();
      value = make(l, o);
      made.set(key, value);
    }
    return value;
  };
};

export function installIntl() {
  const g = globalThis as { Intl?: unknown };
  if (g.Intl) return;
  g.Intl = { DateTimeFormat, NumberFormat, RelativeTimeFormat, PluralRules, Collator, ListFormat, Segmenter, Locale, getCanonicalLocales: (l: string | string[]) => N.intl.canonicalize(Array.isArray(l) ? l : [l]), supportedValuesOf: () => [] };
  Date.prototype.toLocaleString = function (this: Date, l?: string | string[], o?: Intl.DateTimeFormatOptions) { if (Number.isNaN(this.getTime())) return "Invalid Date"; return new DateTimeFormat(l, o ?? { dateStyle: "short", timeStyle: "medium" }).format(this); };
  Date.prototype.toLocaleDateString = function (this: Date, l?: string | string[], o?: Intl.DateTimeFormatOptions) { if (Number.isNaN(this.getTime())) return "Invalid Date"; return new DateTimeFormat(l, o ?? { dateStyle: "short" }).format(this); };
  Date.prototype.toLocaleTimeString = function (this: Date, l?: string | string[], o?: Intl.DateTimeFormatOptions) { if (Number.isNaN(this.getTime())) return "Invalid Date"; return new DateTimeFormat(l, o ?? { timeStyle: "medium" }).format(this); };
  const numberFormat = cached((l, o) => new NumberFormat(l, o as Intl.NumberFormatOptions | undefined));
  const collator = cached((l, o) => new Collator(l, o as Intl.CollatorOptions | undefined));
  Number.prototype.toLocaleString = function (this: number, l?: string | string[], o?: Intl.NumberFormatOptions) { return numberFormat(l, o).format(Number(this)); };
  String.prototype.localeCompare = function (this: string, other: string, l?: string | string[], o?: Intl.CollatorOptions) { return collator(l, o).compare(String(this), other); };
}