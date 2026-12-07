// `Intl` for Stella Views. The view VM has no `Intl` global and its `Number.prototype.toLocaleString`
// ignores locales and options, while models format with both from habit. The compiler adds this file
// to the program of any view that mentions `Intl` or `toLocaleString` (compile.ts), after the runtime:
// numbers, plurals, lists and relative times are formatted here; dates go through the VM's own
// `Date.prototype.toLocale…String`, which is ICU and takes the same options.
const Intl = (function () {
  "use strict";
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const DEFAULT_LOCALE = "en-US";
  const nativeDateString = Date.prototype.toLocaleString;
  const nativeDateOnly = Date.prototype.toLocaleDateString;
  const nativeTimeOnly = Date.prototype.toLocaleTimeString;
  const nativeNumberString = Number.prototype.toLocaleString;

  function localeOf(locales) {
    const first = Array.isArray(locales) ? locales[0] : locales;
    return typeof first === "string" && first ? first : DEFAULT_LOCALE;
  }
  function lang(locale) {
    const dash = locale.indexOf("-");
    const under = locale.indexOf("_");
    const cut = dash < 0 ? under : under < 0 ? dash : dash < under ? dash : under;
    return (cut < 0 ? locale : locale.slice(0, cut)).toLowerCase();
  }

  // ---------------------------------------------------------------- numbers

  /** Group and decimal marks, and where a currency goes, for the languages people use most. */
  const SYMBOLS = {
    en: [",", ".", true], ja: [",", ".", true], zh: [",", ".", true], ko: [",", ".", true], he: [",", ".", true], th: [",", ".", true], hi: [",", ".", true],
    de: [".", ",", false], es: [".", ",", false], it: [".", ",", false], nl: [".", ",", false], pt: [".", ",", false], id: [".", ",", false], tr: [".", ",", false], da: [".", ",", false], el: [".", ",", false],
    fr: [" ", ",", false], ru: [" ", ",", false], sv: [" ", ",", false], nb: [" ", ",", false], no: [" ", ",", false], fi: [" ", ",", false], pl: [" ", ",", false], cs: [" ", ",", false], uk: [" ", ",", false], hu: [" ", ",", false],
  };
  const symbolsCache = new Map();
  function symbolsOf(locale) {
    let hit = symbolsCache.get(locale);
    if (hit) return hit;
    const lo = locale.toLowerCase();
    if (lo === "de-ch" || lo === "de-li") hit = ["’", ".", true];
    else if (lo === "en-in") hit = [",", ".", true, true];
    else if (lo === "pt-br") hit = [".", ",", true];
    else hit = SYMBOLS[lang(locale)] || SYMBOLS.en;
    if (symbolsCache.size > 64) symbolsCache.clear();
    symbolsCache.set(locale, hit);
    return hit;
  }

  const CURRENCY_SYMBOLS = {
    USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "CN¥", INR: "₹", KRW: "₩", CAD: "CA$", AUD: "A$", NZD: "NZ$", HKD: "HK$", SGD: "SGD",
    BRL: "R$", MXN: "MX$", CHF: "CHF", SEK: "SEK", NOK: "NOK", DKK: "DKK", PLN: "PLN", RUB: "RUB", TRY: "TRY", ZAR: "ZAR", ILS: "₪",
    THB: "THB", PHP: "₱", VND: "₫", TWD: "NT$", IDR: "IDR", MYR: "MYR", AED: "AED", SAR: "SAR", NGN: "NGN", EGP: "EGP", PKR: "PKR",
    BTC: "BTC", ETH: "ETH",
  };
  const NARROW_SYMBOLS = { USD: "$", CAD: "$", AUD: "$", NZD: "$", HKD: "$", SGD: "$", MXN: "$", TWD: "$", CNY: "¥", JPY: "¥", BRL: "R$", SEK: "kr", NOK: "kr", DKK: "kr", PLN: "zł", RUB: "₽", TRY: "₺", ZAR: "R", THB: "฿", IDR: "Rp", MYR: "RM", NGN: "₦", PKR: "Rs", EGP: "E£", KRW: "₩", INR: "₹", EUR: "€", GBP: "£", ILS: "₪", PHP: "₱", VND: "₫" };
  const CURRENCY_NAMES = { USD: ["US dollar", "US dollars"], EUR: ["euro", "euros"], GBP: ["British pound", "British pounds"], JPY: ["Japanese yen", "Japanese yen"], INR: ["Indian rupee", "Indian rupees"], CAD: ["Canadian dollar", "Canadian dollars"], AUD: ["Australian dollar", "Australian dollars"], CNY: ["Chinese yuan", "Chinese yuan"], CHF: ["Swiss franc", "Swiss francs"], MXN: ["Mexican peso", "Mexican pesos"], BRL: ["Brazilian real", "Brazilian reals"], KRW: ["South Korean won", "South Korean won"] };
  const ZERO_DECIMAL = { JPY: 1, KRW: 1, VND: 1, IDR: 1, CLP: 1, ISK: 1, HUF: 0, TWD: 0 };

  const UNITS = {
    percent: ["%", "percent", "%"], byte: ["byte", "bytes", "B"], kilobyte: ["kB", "kilobytes", "kB"], megabyte: ["MB", "megabytes", "MB"], gigabyte: ["GB", "gigabytes", "GB"], terabyte: ["TB", "terabytes", "TB"],
    bit: ["bit", "bits", "bit"], kilobit: ["kb", "kilobits", "kb"], megabit: ["Mb", "megabits", "Mb"],
    millisecond: ["ms", "milliseconds", "ms"], second: ["sec", "seconds", "s"], minute: ["min", "minutes", "m"], hour: ["hr", "hours", "h"], day: ["day", "days", "d"], week: ["wk", "weeks", "w"], month: ["mth", "months", "m"], year: ["yr", "years", "y"],
    millimeter: ["mm", "millimeters", "mm"], centimeter: ["cm", "centimeters", "cm"], meter: ["m", "meters", "m"], kilometer: ["km", "kilometers", "km"], inch: ["in", "inches", "″"], foot: ["ft", "feet", "′"], yard: ["yd", "yards", "yd"], mile: ["mi", "miles", "mi"],
    gram: ["g", "grams", "g"], kilogram: ["kg", "kilograms", "kg"], ounce: ["oz", "ounces", "oz"], pound: ["lb", "pounds", "lb"], stone: ["st", "stones", "st"],
    liter: ["L", "liters", "L"], milliliter: ["mL", "milliliters", "mL"], gallon: ["gal", "gallons", "gal"], "fluid-ounce": ["fl oz", "fluid ounces", "fl oz"],
    celsius: ["°C", "degrees Celsius", "°C"], fahrenheit: ["°F", "degrees Fahrenheit", "°"], degree: ["deg", "degrees", "°"],
    "kilometer-per-hour": ["km/h", "kilometers per hour", "km/h"], "mile-per-hour": ["mph", "miles per hour", "mph"], "meter-per-second": ["m/s", "meters per second", "m/s"],
    calorie: ["cal", "calories", "cal"], kilocalorie: ["kcal", "kilocalories", "kcal"], kilowatt: ["kW", "kilowatts", "kW"], watt: ["W", "watts", "W"], "kilowatt-hour": ["kWh", "kilowatt-hours", "kWh"],
    acre: ["ac", "acres", "ac"], hectare: ["ha", "hectares", "ha"],
  };
  const TIGHT_UNITS = { percent: 1, celsius: 1, fahrenheit: 1, degree: 1 };

  const isAllZero = (s) => {
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) !== 48) return false;
    return true;
  };
  const stripLeadZero = (s) => {
    let i = 0;
    const n = s.length;
    while (i < n - 1 && s.charCodeAt(i) === 48) i++;
    return i === 0 ? s : s.slice(i);
  };

  /** The shortest decimal digits of a finite, non-negative number: [digits, exponent] with value = 0.digits × 10^exponent. */
  function decimalOf(x) {
    let s = String(x);
    let exp = 0;
    const e = s.indexOf("e");
    if (e >= 0) {
      exp = Number(s.slice(e + 1));
      s = s.slice(0, e);
    }
    const dot = s.indexOf(".");
    const intPart = dot >= 0 ? s.slice(0, dot) : s;
    const fracPart = dot >= 0 ? s.slice(dot + 1) : "";
    let iStart = 0;
    while (iStart < intPart.length && intPart.charCodeAt(iStart) === 48) iStart++;
    let point;
    let raw;
    if (iStart < intPart.length) {
      point = (intPart.length - iStart) + exp;
      raw = (iStart === 0 ? intPart : intPart.slice(iStart)) + fracPart;
    } else {
      let fStart = 0;
      while (fStart < fracPart.length && fracPart.charCodeAt(fStart) === 48) fStart++;
      if (fStart >= fracPart.length) return { digits: "0", point: 1 };
      point = -fStart + exp;
      raw = fStart === 0 ? fracPart : fracPart.slice(fStart);
    }
    let end = raw.length;
    while (end > 0 && raw.charCodeAt(end - 1) === 48) end--;
    if (end === 0) return { digits: "0", point: 1 };
    return { digits: end === raw.length ? raw : raw.slice(0, end), point };
  }

  /** Adds one to a string of digits ("199" → "200", "99" → "100"). */
  function increment(digits) {
    let i = digits.length - 1;
    while (i >= 0 && digits.charCodeAt(i) === 57) i--;
    const zeros = digits.length - 1 - i;
    if (i < 0) return "1" + "0".repeat(zeros);
    return digits.slice(0, i) + String.fromCharCode(digits.charCodeAt(i) + 1) + (zeros > 0 ? "0".repeat(zeros) : "");
  }

  /** Keeps the first `keep` digits, rounding half away from zero (as Intl does); the point moves when it carries. */
  function keepDigits(d, keep) {
    let digits = d.digits;
    let point = d.point;
    if (keep < 0) return { digits: "", point };
    if (digits.length > keep) {
      const up = digits.charCodeAt(keep) >= 53;
      digits = digits.slice(0, keep);
      if (up) {
        const next = increment(digits);
        if (next.length > digits.length) point += 1;
        digits = next;
      }
    }
    return { digits, point };
  }

  /** Digits and a point as [integer digits, fraction digits]. */
  function split(digits, point) {
    if (!digits) return ["0", ""];
    if (point <= 0) return ["0", "0".repeat(-point) + digits];
    if (point >= digits.length) return [digits + "0".repeat(point - digits.length), ""];
    return [digits.slice(0, point), digits.slice(point)];
  }

  const POW10 = [1, 10, 100, 1000, 10000, 100000, 1000000];
  const PAD_ZEROS = ["", "0", "00", "000", "0000", "00000", "000000"];

  /** Rounds to `places` decimals, as [integer digits, fraction digits padded to `places`]. */
  function roundFixed(x, places) {
    if (x === 0) return ["0", places > 0 ? (places <= 6 ? PAD_ZEROS[places] : "0".repeat(places)) : ""];
    // Fast native arithmetic path: `decimalOf(x)` differs from IEEE-754 `x` by at most 0.5 ULP(x),
    // and `x * p` adds at most 0.5 ULP(scaled), so `|exact(decimal(x)) * p - scaled| <= 2^-51 * scaled`
    // (~4.44e-16 * scaled). Using a >200x wider magnitude-dependent guard (`1e-9 + scaled * 1e-13`)
    // and capping `scaled < 1e12` (well below MAX_SAFE_INTEGER) guarantees exact parity with
    // decimal half-away-from-zero rounding while keeping common values off string parsing.
    if (places >= 0 && places <= 6 && x > 0) {
      const p = POW10[places];
      const scaled = x * p;
      if (scaled < 1e12) {
        const fl = Math.floor(scaled);
        const rem = scaled - fl;
        const tol = 1e-9 + scaled * 1e-13;
        if (rem < 0.5 - tol || rem > 0.5 + tol) {
          const rounded = rem >= 0.5 ? fl + 1 : fl;
          if (places === 0) return [String(rounded), ""];
          const intVal = Math.floor(rounded / p);
          const fracVal = rounded - intVal * p;
          const fs = String(fracVal);
          return [String(intVal), fs.length < places ? PAD_ZEROS[places - fs.length] + fs : fs];
        }
      }
    }
    const d = decimalOf(x);
    if (d.digits === "0") return ["0", places > 0 ? "0".repeat(places) : ""];
    const kept = keepDigits(d, d.point + places);
    let [int, frac] = split(kept.digits, kept.point);
    if (frac.length > places) frac = frac.slice(0, places);
    else if (frac.length < places) frac += "0".repeat(places - frac.length);
    return [stripLeadZero(int) || "0", frac];
  }

  /** Rounds to `sig` significant digits, as [integer digits, fraction digits]. */
  function roundSignificant(x, sig) {
    if (x === 0) return ["0", ""];
    const d = decimalOf(x);
    if (d.digits === "0") return ["0", ""];
    const kept = keepDigits(d, sig);
    let kd = kept.digits;
    let end = kd.length;
    while (end > 0 && kd.charCodeAt(end - 1) === 48) end--;
    const [int, frac] = split(end > 0 ? kd.slice(0, end) : "0", kept.point);
    return [stripLeadZero(int) || "0", frac];
  }

  /** How many significant digits [int, frac] shows. */
  const significant = (int, frac) => {
    if (isAllZero(int)) {
      let i = 0;
      while (i < frac.length && frac.charCodeAt(i) === 48) i++;
      return frac.length - i;
    }
    let i = 0;
    while (i < int.length && int.charCodeAt(i) === 48) i++;
    return (int.length - i) + frac.length;
  };

  function trimFraction(frac, min) {
    let end = frac.length;
    while (end > min && frac.charCodeAt(end - 1) === 48) end--;
    return end === frac.length ? frac : frac.slice(0, end);
  }

  function groupInt(int, sep, indian, useGrouping, min2) {
    const len = int.length;
    if (useGrouping === false || len < 4 || (min2 && len < 5)) return int;
    if (indian && len > 3) {
      const last = int.slice(len - 3);
      let pos = len - 3;
      const parts = [];
      while (pos > 2) {
        parts.push(int.slice(pos - 2, pos));
        pos -= 2;
      }
      if (pos > 0) parts.push(int.slice(0, pos));
      parts.reverse();
      return parts.join(sep) + sep + last;
    }
    const first = len % 3 || 3;
    let out = int.slice(0, first);
    for (let i = first; i < len; i += 3) out += sep + int.slice(i, i + 3);
    return out;
  }

  const COMPACT_SHORT = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  const COMPACT_LONG = [[1e12, " trillion"], [1e9, " billion"], [1e6, " million"], [1e3, " thousand"]];

  class NumberFormat {
    constructor(locales, options) {
      const o = options || {};
      this.locale = localeOf(locales);
      this.style = o.style || "decimal";
      this.currency = o.currency ? String(o.currency).toUpperCase() : undefined;
      if (this.style === "currency" && !this.currency) throw new TypeError("Currency code is required with currency style.");
      this.currencyDisplay = o.currencyDisplay || "symbol";
      this.currencySign = o.currencySign || "standard";
      this.unit = o.unit;
      this.unitDisplay = o.unitDisplay || "short";
      this.notation = o.notation || "standard";
      this.compactDisplay = o.compactDisplay || "short";
      this.signDisplay = o.signDisplay || "auto";
      this.useGrouping = o.useGrouping === undefined ? (this.notation === "compact" ? "min2" : "auto") : o.useGrouping;
      this.minimumIntegerDigits = o.minimumIntegerDigits || 1;
      const curDigits = this.style === "currency" ? (ZERO_DECIMAL[this.currency] === 1 ? 0 : 2) : 0;
      const defMax = this.style === "currency" ? curDigits : this.style === "percent" ? 0 : 3;
      const defMin = this.style === "currency" ? curDigits : 0;
      let min = o.minimumFractionDigits;
      let max = o.maximumFractionDigits;
      if (min !== undefined) min = Math.max(0, Math.min(100, Number(min)));
      if (max !== undefined) max = Math.max(0, Math.min(100, Number(max)));
      if (min === undefined && max === undefined) {
        min = defMin;
        max = defMax;
      } else if (min === undefined) min = Math.min(defMin, max);
      else if (max === undefined) max = Math.max(defMax, min);
      else if (min > max) throw new RangeError("maximumFractionDigits value is out of range.");
      this.minimumFractionDigits = min;
      this.maximumFractionDigits = max;
      this.minimumSignificantDigits = o.minimumSignificantDigits;
      this.maximumSignificantDigits = o.maximumSignificantDigits;
      this.fractionGiven = o.minimumFractionDigits !== undefined || o.maximumFractionDigits !== undefined;
      if (this.minimumSignificantDigits !== undefined || this.maximumSignificantDigits !== undefined) {
        this.minimumSignificantDigits = this.minimumSignificantDigits || 1;
        this.maximumSignificantDigits = this.maximumSignificantDigits || 21;
      }
      // Precompute locale & static currency decorations once per formatter instance.
      const l = lang(this.locale);
      const sym = symbolsOf(this.locale);
      this._lang = l;
      this._group = sym[0];
      this._decimal = sym[1];
      this._currencyFirst = sym[2];
      this._indian = !!sym[3];
      this._useGroup = this.useGrouping !== false && this.useGrouping !== "false";
      this._min2 = this.useGrouping === "min2";
      this._pctSpace = this.style === "percent" && l !== "en" && l !== "ja" && l !== "zh" && l !== "ko" && l !== "he" && l !== "th" && l !== "hi";
      this._staticCur = "";
      this._curSpaced = false;
      if (this.style === "currency" && this.currencyDisplay !== "name") {
        const code = this.currency;
        let cur;
        if (this.currencyDisplay === "code") cur = code;
        else if (this.currencyDisplay === "narrowSymbol") cur = NARROW_SYMBOLS[code] || CURRENCY_SYMBOLS[code] || code;
        else cur = l !== "en" && NARROW_SYMBOLS[code] && code !== "USD" && code !== "CAD" && code !== "AUD" ? NARROW_SYMBOLS[code] : CURRENCY_SYMBOLS[code] || code;
        if (code === "USD" && l !== "en" && this.currencyDisplay === "symbol") cur = "$";
        if (code === "JPY" && l === "ja" && this.currencyDisplay === "symbol") cur = "￥";
        this._staticCur = cur;
        this._curSpaced = cur.length === 3 && cur.charCodeAt(0) >= 65 && cur.charCodeAt(0) <= 90 && cur.charCodeAt(1) >= 65 && cur.charCodeAt(1) <= 90 && cur.charCodeAt(2) >= 65 && cur.charCodeAt(2) <= 90;
      }
    }
  }

  /** The parts of one number, as `formatToParts` gives them. */
  NumberFormat.prototype.formatToParts = function (value) {
    const parts = [];
    const add = (type, text) => {
      if (text !== "") parts.push({ type, value: text });
    };
    let x = typeof value === "bigint" ? Number(value) : Number(value);
    const [group, decimal, currencyFirst, indian] = symbolsOf(this.locale);
    if (x !== x) {
      add("nan", "NaN");
      return parts;
    }
    const negative = x < 0 || Object.is(x, -0);
    x = Math.abs(x);
    if (this.style === "percent") x = x * 100;
    let suffix = "";
    let compactWord = "";
    let int;
    let frac;
    let exponent = null;
    if (x === Infinity) {
      int = "∞";
      frac = "";
    } else {
      if (this.notation === "compact") {
        const table = this.compactDisplay === "long" ? COMPACT_LONG : COMPACT_SHORT;
        for (let i = 0; i < table.length; i++) {
          if (x >= table[i][0] * 0.9995) {
            const scaled = x / table[i][0];
            const r = this.roundCompact(scaled);
            int = r[0];
            frac = r[1];
            compactWord = table[i][1];
            break;
          }
        }
        if (int === undefined) [int, frac] = this.roundCompact(x);
      } else if (this.notation === "scientific" || this.notation === "engineering") {
        let e = x === 0 ? 0 : Math.floor(Math.log10(x));
        if (this.notation === "engineering") e = Math.floor(e / 3) * 3;
        const mant = x === 0 ? 0 : x / Math.pow(10, e);
        [int, frac] = this.round(mant, 3);
        if (Number(int) >= 10 && this.notation === "scientific") {
          e += 1;
          [int, frac] = this.round(mant / 10, 3);
        }
        exponent = String(e);
      } else [int, frac] = this.round(x, null);
    }
    if (int !== "∞") while (int.length < this.minimumIntegerDigits) int = "0" + int;
    const zero = int !== "∞" && /^0*$/.test(int) && /^0*$/.test(frac);
    const accounting = this.currencySign === "accounting" && negative && !zero;
    let sign = "";
    const s = this.signDisplay;
    if (s === "never") sign = "";
    else if (s === "always") sign = negative ? "-" : "+";
    else if (s === "exceptZero") sign = zero ? "" : negative ? "-" : "+";
    else if (s === "negative") sign = negative && !zero ? "-" : "";
    else sign = negative ? "-" : "";
    if (accounting) sign = "";

    let currency = "";
    let currencyAfterWord = false;
    if (this.style === "currency") {
      const code = this.currency;
      if (this.currencyDisplay === "code") currency = code;
      else if (this.currencyDisplay === "name") {
        const names = CURRENCY_NAMES[code];
        currency = names ? (int === "1" && !frac ? names[0] : names[1]) : code;
        currencyAfterWord = true;
      } else if (this.currencyDisplay === "narrowSymbol") currency = NARROW_SYMBOLS[code] || CURRENCY_SYMBOLS[code] || code;
      else currency = (lang(this.locale) !== "en" && NARROW_SYMBOLS[code] && code !== "USD" && code !== "CAD" && code !== "AUD") ? NARROW_SYMBOLS[code] : CURRENCY_SYMBOLS[code] || code;
      if (code === "USD" && lang(this.locale) !== "en" && this.currencyDisplay === "symbol") currency = "$";
      if (code === "JPY" && lang(this.locale) === "ja" && this.currencyDisplay === "symbol") currency = "￥";
    }
    const spaced = currency && /^[A-Z]{3}$/.test(currency);
    const before = currency && !currencyAfterWord && currencyFirst;
    if (accounting) add("literal", "(");
    if (sign) add(sign === "-" ? "minusSign" : "plusSign", sign);
    if (before) {
      add("currency", currency);
      if (spaced) add("literal", " ");
    }
    if (int === "∞") add("infinity", "∞");
    else {
      const grouped = groupInt(int, group, indian, this.useGrouping !== false && this.useGrouping !== "false", this.useGrouping === "min2");
      const chunks = grouped.split(group);
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) add("group", group);
        add("integer", chunks[i]);
      }
      if (frac) {
        add("decimal", decimal);
        add("fraction", frac);
      }
    }
    if (exponent !== null) {
      add("exponentSeparator", "E");
      if (exponent[0] === "-") {
        add("exponentMinusSign", "-");
        add("exponentInteger", exponent.slice(1));
      } else add("exponentInteger", exponent);
    }
    if (compactWord) {
      if (compactWord[0] === " ") add("literal", " ");
      add("compact", compactWord.trim());
    }
    if (this.style === "percent") {
      if (lang(this.locale) !== "en" && !/^(ja|zh|ko|he|th|hi)$/.test(lang(this.locale))) add("literal", " ");
      add("percentSign", "%");
    }
    if (this.style === "unit") {
      const u = UNITS[this.unit];
      const plural = !(int === "1" && !frac);
      const word = u ? (this.unitDisplay === "long" ? (plural ? u[1] : u[1].replace(/s$/, "").replace(/feet$/, "foot").replace(/inche$/, "inch")) : this.unitDisplay === "narrow" ? u[2] : u[0]) : String(this.unit || "");
      const shortPlural = u && this.unitDisplay === "short" && (this.unit === "day" || this.unit === "byte") && plural ? word + "s" : word;
      if (!(TIGHT_UNITS[this.unit] === 1 && this.unitDisplay !== "long") && this.unitDisplay !== "narrow") add("literal", " ");
      add("unit", shortPlural);
    }
    if (currency && !before) {
      add("literal", currencyAfterWord ? " " : " ");
      add("currency", currency);
    }
    if (accounting) add("literal", ")");
    return parts;
  };

  NumberFormat.prototype.round = function (x, maxFracOverride) {
    if (this.minimumSignificantDigits !== undefined) {
      let [int, frac] = roundSignificant(x, this.maximumSignificantDigits);
      while (significant(int, frac) < this.minimumSignificantDigits && frac.length < 20) frac += "0";
      return [int, frac];
    }
    const max = maxFracOverride === null || maxFracOverride === undefined ? this.maximumFractionDigits : maxFracOverride;
    const min = maxFracOverride === null || maxFracOverride === undefined ? this.minimumFractionDigits : 0;
    const [int, frac] = roundFixed(x, max);
    return [int, trimFraction(frac, min)];
  };

  /** Compact numbers round to two significant digits, or to whole units once there are more (1.2K, 12K, 123K). */
  NumberFormat.prototype.roundCompact = function (x) {
    if (this.minimumSignificantDigits !== undefined || this.fractionGiven) return this.round(x, null);
    const whole = roundFixed(x, 0);
    if (whole[0].length >= 2) return [whole[0], ""];
    const [int, frac] = roundSignificant(x, 2);
    return [int, trimFraction(frac, 0)];
  };

  NumberFormat.prototype.format = function (value) {
    // Fast direct string path for the common standard-notation decimal/currency/percent formats:
    // skips allocating the `formatToParts` array, per-part objects, and `grouped.split(group)`.
    if (
      this.notation === "standard" &&
      this.minimumSignificantDigits === undefined &&
      this.style !== "unit" &&
      this.currencyDisplay !== "name"
    ) {
      let x = typeof value === "bigint" ? Number(value) : Number(value);
      if (x !== x) return "NaN";
      const negative = x < 0 || Object.is(x, -0);
      x = Math.abs(x);
      if (this.style === "percent") x = x * 100;
      let int;
      let frac;
      if (x === Infinity) {
        int = "∞";
        frac = "";
      } else {
        const r = roundFixed(x, this.maximumFractionDigits);
        int = r[0];
        frac = trimFraction(r[1], this.minimumFractionDigits);
        if (int.length < this.minimumIntegerDigits) int = "0".repeat(this.minimumIntegerDigits - int.length) + int;
      }
      const zero = int !== "∞" && isAllZero(int) && isAllZero(frac);
      const accounting = this.currencySign === "accounting" && negative && !zero;
      let sign = "";
      if (!accounting) {
        const sd = this.signDisplay;
        if (sd === "auto") sign = negative ? "-" : "";
        else if (sd === "always") sign = negative ? "-" : "+";
        else if (sd === "exceptZero") sign = zero ? "" : negative ? "-" : "+";
        else if (sd === "negative") sign = negative && !zero ? "-" : "";
      }
      const cur = this._staticCur;
      const before = cur !== "" && this._currencyFirst;
      let out = accounting ? "(" : "";
      if (sign) out += sign;
      if (before) {
        out += cur;
        if (this._curSpaced) out += " ";
      }
      if (int === "∞") out += "∞";
      else {
        out += groupInt(int, this._group, this._indian, this._useGroup, this._min2);
        if (frac) out += this._decimal + frac;
      }
      if (this.style === "percent") out += this._pctSpace ? " %" : "%";
      if (cur !== "" && !before) out += " " + cur;
      if (accounting) out += ")";
      return out;
    }
    const parts = this.formatToParts(value);
    let s = "";
    for (let i = 0; i < parts.length; i++) s += parts[i].value;
    return s;
  };
  NumberFormat.prototype.formatRange = function (a, b) {
    return this.format(a) + "–" + this.format(b);
  };
  NumberFormat.prototype.resolvedOptions = function () {
    const out = { locale: this.locale, numberingSystem: "latn", style: this.style, minimumIntegerDigits: this.minimumIntegerDigits, minimumFractionDigits: this.minimumFractionDigits, maximumFractionDigits: this.maximumFractionDigits, useGrouping: this.useGrouping, notation: this.notation, signDisplay: this.signDisplay };
    if (this.currency) {
      out.currency = this.currency;
      out.currencyDisplay = this.currencyDisplay;
      out.currencySign = this.currencySign;
    }
    if (this.unit) {
      out.unit = this.unit;
      out.unitDisplay = this.unitDisplay;
    }
    if (this.minimumSignificantDigits !== undefined) {
      out.minimumSignificantDigits = this.minimumSignificantDigits;
      out.maximumSignificantDigits = this.maximumSignificantDigits;
    }
    return out;
  };
  NumberFormat.supportedLocalesOf = (locales) => (Array.isArray(locales) ? locales : locales ? [locales] : []);

  // ---------------------------------------------------------------- dates

  const COMPONENTS = ["weekday", "era", "year", "month", "day", "dayPeriod", "hour", "minute", "second", "fractionalSecondDigits", "dateStyle", "timeStyle"];
  const UTC_ZONES = { utc: 1, "etc/utc": 1, gmt: 1, "etc/gmt": 1, "etc/universal": 1, "etc/zulu": 1, z: 1, zulu: 1, universal: 1 };

  /** The host's time zone (`ViewInput.zone`: `{ id?, posix }`), or null when the host gave none. */
  function hostZone() {
    const zone = typeof __sv_main === "function" ? __sv_main.zone : null;
    return zone && typeof zone === "object" && typeof zone.posix === "string" && zone.posix ? zone : null;
  }
  /** Which of the host zone's names the VM resolves: its IANA name, or (no zone files here) its POSIX rule. */
  let hostZoneName = null;
  function withZone(options, name) {
    const o = {};
    for (const k in options || {}) o[k] = options[k];
    o.timeZone = name;
    return o;
  }
  /**
   * The VM's own zone comes from `TZ` or `/etc/localtime`, which a phone app can't read: formatting a date there
   * without a zone stopped the run. So with no `timeZone` asked for, a date is formatted in the host's zone by name.
   */
  function formatInHostZone(fn, date, locale, options) {
    const zone = hostZone();
    if (!zone) return undefined;
    if (zone.id && hostZoneName !== zone.posix) {
      try {
        const text = fn.call(date, locale, withZone(options, zone.id));
        hostZoneName = zone.id;
        return text;
      } catch (error) {
        // The name worked before, so this is the call's own error (its options), not the zone.
        if (hostZoneName === zone.id) throw error;
        hostZoneName = zone.posix;
      }
    }
    return fn.call(date, locale, withZone(options, zone.posix));
  }

  /** Formats `date` as `toLocaleString` with `options`; a time zone the VM can't resolve falls back to UTC arithmetic or the local zone instead of throwing. */
  function formatDate(date, locale, options, dateOnly) {
    const fn = dateOnly === "time" ? nativeTimeOnly : dateOnly ? nativeDateOnly : nativeDateString;
    if (!options || options.timeZone === undefined) {
      const text = formatInHostZone(fn, date, locale, options);
      if (text !== undefined) return text;
    }
    try {
      return fn.call(date, locale, options);
    } catch (error) {
      if (!options || options.timeZone === undefined) throw error;
      const zone = String(options.timeZone).toLowerCase();
      const rest = {};
      for (const k in options) if (k !== "timeZone" && k !== "timeZoneName") rest[k] = options[k];
      if (UTC_ZONES[zone] === 1) {
        // The UTC wall clock is the local wall clock moved by the local offset.
        const shifted = new Date(date.getTime() + date.getTimezoneOffset() * 60000);
        const text = fn.call(shifted, locale, rest);
        return options.timeZoneName ? text + " UTC" : text;
      }
      const local = formatInHostZone(fn, date, locale, rest);
      return local !== undefined ? local : fn.call(date, locale, rest);
    }
  }

  class DateTimeFormat {
    constructor(locales, options) {
      this.locale = localeOf(locales);
      const o = {};
      for (const k in options || {}) if (options[k] !== undefined) o[k] = options[k];
      this.options = o;
      this.hasComponents = COMPONENTS.some((k) => hasOwn(o, k));
    }
  }
  const dateOf = (value) => (value === undefined ? new Date() : value instanceof Date ? value : new Date(value));
  DateTimeFormat.prototype.format = function (value) {
    const d = dateOf(value);
    if (isNaN(d.getTime())) throw new RangeError("Invalid time value");
    // With no date or time fields, Intl.DateTimeFormat shows the date alone.
    return formatDate(d, this.locale, this.options, !this.hasComponents);
  };
  DateTimeFormat.prototype.formatToParts = function (value) {
    const d = dateOf(value);
    const whole = this.format(d);
    const o = this.options;
    const fields = [];
    const want = (k) => hasOwn(o, k) || (!this.hasComponents && (k === "year" || k === "month" || k === "day"));
    const one = (opts) => formatDate(d, this.locale, { ...opts, ...(o.timeZone ? { timeZone: o.timeZone } : {}), ...(o.hour12 !== undefined ? { hour12: o.hour12 } : {}) }, false);
    if (want("weekday")) fields.push(["weekday", one({ weekday: o.weekday || "long" })]);
    if (want("month")) fields.push(["month", one({ month: o.month || "numeric", ...(o.month === "long" || o.month === "short" ? { day: "numeric" } : {}) }).replace(/[\s\d,.]+/g, (m) => (/^\D+$/.test(m) ? m : "")).trim()]);
    if (want("day")) fields.push(["day", String(o.day === "2-digit" ? String(d.getDate()).padStart(2, "0") : d.getDate())]);
    if (want("year")) fields.push(["year", one({ year: o.year || "numeric" })]);
    if (want("hour")) {
      const text = one({ hour: o.hour });
      fields.push(["hour", text.replace(/\D+/g, "")]);
      const period = text.replace(/[\d\s]+/g, "");
      if (period) fields.push(["dayPeriod", period]);
    }
    if (want("minute")) fields.push(["minute", String(d.getMinutes()).padStart(2, "0")]);
    if (want("second")) fields.push(["second", String(d.getSeconds()).padStart(2, "0")]);
    const claimed = [];
    for (let i = 0; i < fields.length; i++) {
      const [type, text] = fields[i];
      if (!text) continue;
      let from = 0;
      for (;;) {
        const at = whole.indexOf(text, from);
        if (at < 0) break;
        if (!claimed.some((c) => at < c[1] && at + text.length > c[0])) {
          claimed.push([at, at + text.length, type]);
          break;
        }
        from = at + 1;
      }
    }
    claimed.sort((a, b) => a[0] - b[0]);
    const parts = [];
    let at = 0;
    for (let i = 0; i < claimed.length; i++) {
      const c = claimed[i];
      if (c[0] > at) parts.push({ type: "literal", value: whole.slice(at, c[0]) });
      parts.push({ type: c[2], value: whole.slice(c[0], c[1]) });
      at = c[1];
    }
    if (at < whole.length) parts.push({ type: "literal", value: whole.slice(at) });
    return parts;
  };
  DateTimeFormat.prototype.formatRange = function (a, b) {
    return this.format(a) + " – " + this.format(b);
  };
  DateTimeFormat.prototype.resolvedOptions = function () {
    let timeZone = this.options.timeZone;
    if (!timeZone && hostZone() && hostZone().id) timeZone = hostZone().id;
    if (!timeZone) {
      const offset = -new Date().getTimezoneOffset();
      timeZone = offset === 0 ? "UTC" : "Etc/GMT" + (offset > 0 ? "-" : "+") + Math.abs(Math.round(offset / 60));
    }
    return { locale: this.locale, calendar: "gregory", numberingSystem: "latn", timeZone, ...this.options };
  };
  DateTimeFormat.supportedLocalesOf = NumberFormat.supportedLocalesOf;

  // ---------------------------------------------------------------- plurals, relative times, lists, collation

  class PluralRules {
    constructor(locales, options) {
      this.locale = localeOf(locales);
      this.type = (options && options.type) || "cardinal";
    }
  }
  PluralRules.prototype.select = function (n) {
    const x = Math.abs(Number(n));
    const l = lang(this.locale);
    if (this.type === "ordinal") {
      if (l !== "en") return "other";
      const ten = x % 10;
      const hundred = x % 100;
      if (ten === 1 && hundred !== 11) return "one";
      if (ten === 2 && hundred !== 12) return "two";
      if (ten === 3 && hundred !== 13) return "few";
      return "other";
    }
    if (l === "ja" || l === "zh" || l === "ko" || l === "th" || l === "id" || l === "vi") return "other";
    if (l === "fr" || l === "pt") return x < 2 ? "one" : "other";
    if (l === "ru" || l === "uk" || l === "pl") {
      if (x !== Math.floor(x)) return "other";
      const ten = x % 10;
      const hundred = x % 100;
      if (ten === 1 && hundred !== 11) return l === "pl" && x !== 1 ? "many" : "one";
      if (ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14)) return "few";
      return "many";
    }
    return x === 1 ? "one" : "other";
  };
  PluralRules.prototype.resolvedOptions = function () {
    return { locale: this.locale, type: this.type };
  };

  const REL_UNITS = { year: "year", years: "year", quarter: "quarter", quarters: "quarter", month: "month", months: "month", week: "week", weeks: "week", day: "day", days: "day", hour: "hour", hours: "hour", minute: "minute", minutes: "minute", second: "second", seconds: "second" };
  const REL_SHORT = { year: "yr.", quarter: "qtr.", month: "mo.", week: "wk.", day: "day", hour: "hr.", minute: "min.", second: "sec." };
  const REL_WORDS = { day: ["yesterday", "today", "tomorrow"], year: ["last year", "this year", "next year"], month: ["last month", "this month", "next month"], week: ["last week", "this week", "next week"], quarter: ["last quarter", "this quarter", "next quarter"], hour: [null, "this hour", null], minute: [null, "this minute", null], second: [null, "now", null] };

  class RelativeTimeFormat {
    constructor(locales, options) {
      this.locale = localeOf(locales);
      this.numeric = (options && options.numeric) || "always";
      this.style = (options && options.style) || "long";
      this._nf = new NumberFormat(this.locale);
    }
  }
  RelativeTimeFormat.prototype.format = function (value, unit) {
    const u = REL_UNITS[unit];
    if (!u) throw new RangeError("Invalid unit argument for format() '" + unit + "'");
    const n = Number(value);
    if (this.numeric === "auto" && (n === -1 || n === 0 || n === 1) && REL_WORDS[u] && REL_WORDS[u][n + 1]) return REL_WORDS[u][n + 1];
    const abs = Math.abs(n);
    const count = this._nf.format(abs);
    const word = this.style === "long" ? u + (abs === 1 ? "" : "s") : REL_SHORT[u] === "day" ? (abs === 1 ? "day" : "days") : REL_SHORT[u];
    return n < 0 || Object.is(n, -0) ? count + " " + word + " ago" : "in " + count + " " + word;
  };
  RelativeTimeFormat.prototype.formatToParts = function (value, unit) {
    return [{ type: "literal", value: this.format(value, unit) }];
  };
  RelativeTimeFormat.prototype.resolvedOptions = function () {
    return { locale: this.locale, numeric: this.numeric, style: this.style, numberingSystem: "latn" };
  };

  class ListFormat {
    constructor(locales, options) {
      this.locale = localeOf(locales);
      this.type = (options && options.type) || "conjunction";
      this.style = (options && options.style) || "long";
    }
  }
  ListFormat.prototype.format = function (list) {
    const items = Array.from(list || [], String);
    if (items.length === 0) return "";
    if (items.length === 1) return items[0];
    if (this.type === "unit") return items.join(this.style === "narrow" ? " " : ", ");
    const word = this.type === "disjunction" ? "or" : this.style === "long" ? "and" : "&";
    if (items.length === 2) return items[0] + " " + word + " " + items[1];
    return items.slice(0, -1).join(", ") + ", " + word + " " + items[items.length - 1];
  };
  ListFormat.prototype.formatToParts = function (list) {
    return [{ type: "literal", value: this.format(list) }];
  };

  const foldBaseCache = new Map();
  const foldAccentCache = new Map();
  const numericKeyCache = new Map();

  const fold = (s, sensitivity) => {
    let t = s;
    if (sensitivity === "base" || sensitivity === "accent") t = t.toLowerCase();
    if (sensitivity === "base" && typeof t.normalize === "function") t = t.normalize("NFD").replace(/[̀-ͯ]/g, "");
    return t;
  };
  function foldCached(sensitivity, s) {
    if (sensitivity !== "base" && sensitivity !== "accent") return s;
    const cache = sensitivity === "base" ? foldBaseCache : foldAccentCache;
    let hit = cache.get(s);
    if (hit === undefined) {
      hit = fold(s, sensitivity);
      if (cache.size > 4096) cache.clear();
      cache.set(s, hit);
    }
    return hit;
  }
  /** Pre-parsed numeric collation tokens (`string` or safe `number`), cached across comparisons and renders. */
  function numericTokens(s) {
    let hit = numericKeyCache.get(s);
    if (hit !== undefined) return hit;
    const out = [];
    const len = s.length;
    let i = 0;
    while (i < len) {
      const c = s.charCodeAt(i);
      if (c >= 48 && c <= 57) {
        let end = i + 1;
        while (end < len) {
          const d = s.charCodeAt(end);
          if (d < 48 || d > 57) break;
          end++;
        }
        out.push(Number(s.slice(i, end)));
        i = end;
      } else {
        let end = i + 1;
        while (end < len) {
          const d = s.charCodeAt(end);
          if (d >= 48 && d <= 57) break;
          end++;
        }
        out.push(s.slice(i, end));
        i = end;
      }
    }
    if (numericKeyCache.size > 4096) numericKeyCache.clear();
    numericKeyCache.set(s, out);
    return out;
  }

  class Collator {
    constructor(locales, options) {
      this.locale = localeOf(locales);
      const o = options || {};
      this.numeric = !!o.numeric;
      this.sensitivity = o.sensitivity || "variant";
      const self = this;
      this.compare = function (a, b) {
        return self.compareStrings(String(a), String(b));
      };
    }
  }
  Collator.prototype.compareStrings = function (a, b) {
    if (a === b) return 0;
    const x = foldCached(this.sensitivity, a);
    const y = foldCached(this.sensitivity, b);
    if (x === y) return 0;
    if (this.numeric) {
      const xs = numericTokens(x);
      const ys = numericTokens(y);
      const minLen = xs.length < ys.length ? xs.length : ys.length;
      for (let i = 0; i < minLen; i++) {
        const p = xs[i];
        const q = ys[i];
        if (p === q) continue;
        if (typeof p === "number" && typeof q === "number") return p < q ? -1 : 1;
        const c = String(p).localeCompare(String(q));
        if (c !== 0) return c < 0 ? -1 : 1;
      }
      return xs.length === ys.length ? 0 : xs.length < ys.length ? -1 : 1;
    }
    const c = x.localeCompare(y);
    return c < 0 ? -1 : c > 0 ? 1 : 0;
  };
  Collator.prototype.resolvedOptions = function () {
    return { locale: this.locale, numeric: this.numeric, sensitivity: this.sensitivity, usage: "sort" };
  };

  const intl = {
    NumberFormat,
    DateTimeFormat,
    PluralRules,
    RelativeTimeFormat,
    ListFormat,
    Collator,
    getCanonicalLocales: (locales) => (Array.isArray(locales) ? locales.slice() : locales ? [String(locales)] : []),
    supportedValuesOf: () => [],
  };

  const nfCache = new Map();
  const NF_OPT_KEYS = [
    "style",
    "currency",
    "currencyDisplay",
    "currencySign",
    "unit",
    "unitDisplay",
    "notation",
    "compactDisplay",
    "signDisplay",
    "useGrouping",
    "minimumIntegerDigits",
    "minimumFractionDigits",
    "maximumFractionDigits",
    "minimumSignificantDigits",
    "maximumSignificantDigits",
  ];
  function cachedNumberFormat(locales, options) {
    const loc = localeOf(locales);
    if (options === undefined || options === null) {
      let hit = nfCache.get(loc);
      if (!hit) {
        hit = new NumberFormat(loc);
        if (nfCache.size > 128) nfCache.clear();
        nfCache.set(loc, hit);
      }
      return hit;
    }
    if (typeof options !== "object") return new NumberFormat(loc, options);
    // Read every supported option directly (including non-enumerable or inherited ones) once,
    // encode both type and value, and bypass the cache if any value is non-primitive or contains NUL.
    const norm = {};
    let key = loc;
    for (let i = 0; i < NF_OPT_KEYS.length; i++) {
      const k = NF_OPT_KEYS[i];
      const v = options[k];
      if (v === undefined) {
        key += "\0";
        continue;
      }
      const t = typeof v;
      if (t !== "string" && t !== "number" && t !== "boolean") return new NumberFormat(loc, options);
      if (t === "string" && v.indexOf("\0") >= 0) return new NumberFormat(loc, options);
      norm[k] = v;
      key += "\0" + t.charAt(0) + ":" + String(v);
    }
    let hit = nfCache.get(key);
    if (!hit) {
      hit = new NumberFormat(loc, norm);
      if (nfCache.size > 128) nfCache.clear();
      nfCache.set(key, hit);
    }
    return hit;
  }

  // The VM's own Number#toLocaleString ignores its arguments; Date's take them but throw on a time zone it can't resolve.
  Number.prototype.toLocaleString = function (locales, options) {
    if (locales === undefined && options === undefined) return nativeNumberString.call(this);
    return cachedNumberFormat(locales, options).format(Number(this));
  };
  Date.prototype.toLocaleString = function (locales, options) {
    return formatDate(this, locales, options, false);
  };
  Date.prototype.toLocaleDateString = function (locales, options) {
    return formatDate(this, locales, options, true);
  };
  Date.prototype.toLocaleTimeString = function (locales, options) {
    return formatDate(this, locales, options, "time");
  };
  return intl;
})();
