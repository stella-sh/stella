import { LOCALE_NATIVE_LABELS } from "@stella/contracts/locales";
import { uiState } from "@/platform/ui-state";

export const localLanguageKey = "local-dictation-language";
export const supportsLocalLanguages = typeof process !== "undefined" && (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("tinyasr-dictation");
export const selectedLocalLanguage = (): string => supportsLocalLanguages ? uiState.getItem(localLanguageKey) ?? "" : "";

// Keep the spoken language independent of Stella's interface. Use native
// names so a language can be found even when the interface is unfamiliar.
export const localLanguageNames: Record<string, string> = {
  ...LOCALE_NATIVE_LABELS,
  af: "Afrikaans", am: "አማርኛ", as: "অসমীয়া", az: "Azərbaycanca", ba: "Башҡортса",
  be: "Беларуская", bg: "Български", bn: "বাংলা", bs: "Bosanski", et: "Eesti", fa: "فارسی",
  gu: "ગુજરાતી", hr: "Hrvatski", hy: "Հայերեն", is: "Íslenska", ka: "ქართული", kk: "Қазақша",
  km: "ខ្មែរ", kn: "ಕನ್ನಡ", "ku-Kurmanji": "Kurmancî", "ku-Sorani": "کوردیی سۆرانی", ky: "Кыргызча",
  lo: "ລາວ", lt: "Lietuvių", lv: "Latviešu", mk: "Македонски", ml: "മലയാളം", mn: "Монгол",
  mr: "मराठी", ms: "Bahasa Melayu", my: "မြန်မာ", nn: "Norsk nynorsk", or: "ଓଡ଼ିଆ", pa: "ਪੰਜਾਬੀ",
  si: "සිංහල", sk: "Slovenčina", sl: "Slovenščina", sq: "Shqip", sr: "Српски", sr_latn: "Srpski",
  ta: "தமிழ்", te: "తెలుగు", tg: "Тоҷикӣ", tk: "Türkmençe", tt: "Татарча", uk: "Українська",
  ur: "اردو", "uz-Latn": "Oʻzbekcha", "uz-Cyrl": "Ўзбекча", yue: "粵語",
};
