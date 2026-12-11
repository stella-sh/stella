/** The look's own words. */
export const TEXT = {
  en: { quiet: "The garden is listening." },
  ar: { quiet: "الحديقة تُصغي." },
  cs: { quiet: "Zahrada naslouchá." },
  da: { quiet: "Haven lytter." },
  de: { quiet: "Der Garten hört zu." },
  el: { quiet: "Ο κήπος ακούει." },
  es: { quiet: "El jardín escucha." },
  fi: { quiet: "Puutarha kuuntelee." },
  fr: { quiet: "Le jardin écoute." },
  he: { quiet: "הגן מקשיב." },
  hi: { quiet: "बगीचा सुन रहा है।" },
  hu: { quiet: "A kert figyel." },
  id: { quiet: "Taman sedang mendengarkan." },
  it: { quiet: "Il giardino ascolta." },
  ja: { quiet: "庭が耳をすましています。" },
  ko: { quiet: "정원이 귀 기울이고 있어요." },
  nb: { quiet: "Hagen lytter." },
  nl: { quiet: "De tuin luistert." },
  pl: { quiet: "Ogród słucha." },
  pt: { quiet: "O jardim escuta." },
  ro: { quiet: "Grădina ascultă." },
  ru: { quiet: "Сад слушает." },
  sv: { quiet: "Trädgården lyssnar." },
  th: { quiet: "สวนกำลังฟังอยู่" },
  tr: { quiet: "Bahçe dinliyor." },
  vi: { quiet: "Khu vườn đang lắng nghe." },
  "zh-Hans": { quiet: "花园在聆听。" },
  "zh-Hant": { quiet: "花園在聆聽。" },
};

export const FACE = "Kiwi Maru";

/** The languages the bundled display face can write whole; the rest keep the app's own face rather than mix two. */
const WRITTEN = new Set(["da", "de", "en", "es", "fi", "fr", "id", "it", "nb", "nl", "pt", "sv"]);

/** Whether headings are set in the display face, for the language in use. */
export const voice = { display: true };
export const speaks = (locale: string) => WRITTEN.has(locale);
