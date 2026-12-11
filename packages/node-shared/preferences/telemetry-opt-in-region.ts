/**
 * Where optional telemetry needs a yes first (opt-in): the EU and EEA, the UK, South Korea, China and Québec.
 * Elsewhere the privacy policy and the switches in Settings › Privacy are enough. Read from this computer only
 * (its time zone and locale, no network): a computer set to one of these places is asked.
 */
const OPT_IN_COUNTRIES = new Set([
  // EU
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT",
  "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  // EEA, UK and its crown dependencies, Korea, China
  "IS", "LI", "NO", "GB", "GG", "JE", "IM", "GI", "KR", "CN",
]);

const OPT_IN_TIME_ZONES = new Set([
  "Europe/Amsterdam", "Europe/Athens", "Europe/Berlin", "Europe/Bratislava", "Europe/Brussels", "Europe/Bucharest",
  "Europe/Budapest", "Europe/Busingen", "Europe/Copenhagen", "Europe/Dublin", "Europe/Helsinki", "Europe/Lisbon",
  "Europe/Ljubljana", "Europe/Luxembourg", "Europe/Madrid", "Europe/Malta", "Europe/Mariehamn", "Europe/Nicosia",
  "Europe/Oslo", "Europe/Paris", "Europe/Prague", "Europe/Riga", "Europe/Rome", "Europe/Sofia", "Europe/Stockholm",
  "Europe/Tallinn", "Europe/Vaduz", "Europe/Vienna", "Europe/Vilnius", "Europe/Warsaw", "Europe/Zagreb",
  "Europe/London", "Europe/Belfast", "Europe/Guernsey", "Europe/Isle_of_Man", "Europe/Jersey", "Europe/Gibraltar",
  "Asia/Nicosia", "Asia/Famagusta", "Atlantic/Azores", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Reykjavik",
  "Africa/Ceuta", "Arctic/Longyearbyen", "America/Cayenne", "America/Guadeloupe", "America/Martinique",
  "America/Marigot", "Indian/Reunion", "Indian/Mayotte",
  "Eire", "GB", "GB-Eire", "Iceland", "Poland", "Portugal", "CET", "EET", "MET", "WET",
  "Asia/Seoul", "ROK",
  "Asia/Shanghai", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Urumqi", "Asia/Kashgar", "PRC",
  // Québec: its zones are shared with Ontario (and resolve to America/Toronto), so all of them are asked.
  "America/Montreal", "America/Toronto", "America/Blanc-Sablon", "America/Nipigon", "America/Thunder_Bay",
]);

const systemLocale = (): string => {
  for (const value of [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG]) {
    const fromEnv = value?.split(".")[0]?.replace("_", "-");
    if (fromEnv && fromEnv !== "C" && fromEnv !== "POSIX") return fromEnv;
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return "";
  }
};

let cached: { at: number; value: boolean } | null = null;

/** Read again at most every minute, so a computer moved to another place (time zone) follows soon. */
export const telemetryOptInRequiredHere = (): boolean => {
  const now = Date.now();
  if (cached && now - cached.at < 60_000) return cached.value;
  cached = { at: now, value: requiredNow() };
  return cached.value;
};

const requiredNow = (): boolean => {
  let timeZone = "";
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {}
  if (OPT_IN_TIME_ZONES.has(timeZone)) return true;
  const locale = systemLocale();
  let region = "";
  let language = "";
  try {
    const parsed = new Intl.Locale(locale);
    region = parsed.region?.toUpperCase() ?? "";
    language = parsed.language;
  } catch {}
  if (OPT_IN_COUNTRIES.has(region)) return true;
  return language === "fr" && region === "CA";
};

