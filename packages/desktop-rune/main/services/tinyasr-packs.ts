import type { ModelFileSpec } from "./model-download.js";

// Apache-2.0, upstream models/ at this exact Git revision. Sizes and SHA-256
// cover the original gzip files, before the engine decompresses them.
export const TINYASR_REVISION = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";

const file = (name: string, bytes: number, sha256: string): ModelFileSpec => ({ name, bytes, sha256 });
export const VAD = file("silero_vad.onnx.gz", 1_936_861, "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13");

const packs = [
  { languages: ["en", "ru", "uk"],
    model: file("en-ru-uk.tzf.gz", 33_400_935, "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53") },
  { languages: ["es", "it", "pt"],
    model: file("en-es-it-pt.tzf.gz", 32_201_841, "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20") },
  { languages: ["uz-Latn", "uz-Latin-Russian", "uz-Cyrl"],
    model: file("uz.tzf.gz", 34_192_850, "525696fb30a35ca5adb5615faec55553f451b9c2aa5401b33fa15bec2ae833b6") },
  { languages: ["fa"],
    model: file("fa.tzf.gz", 35_815_700, "aaec798b1752cac92070a21f76ade1eb5773d118990345006f92891978a81514") },
  { languages: ["km"],
    model: file("en-km.tzf.gz", 30_127_841, "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590") },
  { languages: ["ar", "ar-EG", "ar-Levantine", "ar-Gulf", "ar-IQ", "ar-MA", "ar-DZ", "ar-TN", "ar-LY", "ar-SD", "ar-YE", "ar-MR"],
    model: file("ar.tzf.gz", 31_288_207, "5fe1ead077de58c3ad899b9ca8f25bf64797872ca8f8a380d41a8ed927e8cbb4") },
  { languages: ["id", "ms"],
    model: file("id-ms.tzf.gz", 31_307_751, "6182c427226c7ac59e92690fb86cde8414eba8ecb41af1d048bfb19d0e552756") },
  { languages: ["fr", "de"],
    model: file("fr-de.tzf.gz", 32_274_593, "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226") },
  { languages: ["zh-Hans", "zh-Hant"],
    model: file("zh.tzf.gz", 37_248_441, "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea") },
  { languages: ["tr", "az"],
    model: file("tr-az.tzf.gz", 31_313_514, "84120b4649fa4d0d44888ef149d03cac9e4cdfd895d3dd17739f07cc63c85f67") },
  { languages: ["hi", "hi-Deva", "mr", "mr-Deva", "ur"],
    model: file("hi-mr-ur.tzf.gz", 31_845_599, "5f537351717b1770462a9d5b5c073e02a8f861b7610afcf517f7b7127cff3840") },
  { languages: ["pl", "cs", "sk"],
    model: file("pl-cs-sk.tzf.gz", 31_813_790, "571550b959e5214de3d8426db75cf108eda63bb532795200c32f0838fbb91849") },
  { languages: ["bg", "sr", "sr_latn", "hr", "bs", "sl", "mk"],
    model: file("bg-sr-hr-bs-sl-mk.tzf.gz", 36_792_926, "633afa5ce0d5f8395bf340c40d74135e8c688e9039d7a29b2f3793ceb1fe55a9") },
  { languages: ["ko"],
    model: file("ko.tzf.gz", 37_771_646, "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0") },
  { languages: ["vi"],
    model: file("vi.tzf.gz", 36_794_081, "3181dd5e2382c447fb09e204b90dd43f5cf93d44dab32ee20bb2b162cee139bb") },
  { languages: ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"],
    model: file("nl-sv-no-da-is-af.tzf.gz", 38_278_216, "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234") },
  { languages: ["ja", "ja-Hira", "ja-Kana"],
    model: file("ja.tzf.gz", 38_764_152, "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7") },
  { languages: ["he"],
    model: file("he.tzf.gz", 37_799_563, "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365") },
  { languages: ["kk", "ky"],
    model: file("kk-ky.tzf.gz", 37_766_871, "8cebf29c2f128fbbeed46a93681f47303dc80d0418a723671ba56fe2c2da1f06") },
  { languages: ["th", "lo"],
    model: file("th-lo.tzf.gz", 36_804_890, "eb8454822468b5d6b84846cd51ad92b1714278d435cefb818f8b43de68916e5c") },
  { languages: ["my"],
    model: file("my.tzf.gz", 35_838_550, "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce") },
  { languages: ["gu", "pa", "si", "or", "as"],
    model: file("gu-bn-pa-si-or-as.tzf.gz", 38_290_793, "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d") },
  { languages: ["ta", "te", "kn", "ml"],
    model: file("ta-te-kn-ml.tzf.gz", 38_749_394, "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853") },
  { languages: ["hu", "fi", "et"],
    model: file("hu-fi-et.tzf.gz", 37_774_766, "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353") },
  { languages: ["ro", "sq"],
    model: file("ro-sq.tzf.gz", 36_809_390, "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91") },
  { languages: ["el"],
    model: file("el.tzf.gz", 35_845_004, "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361") },
  { languages: ["ka", "hy"],
    model: file("ka-hy.tzf.gz", 36_813_389, "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b") },
  { languages: ["yue"],
    model: file("yue.tzf.gz", 39_728_127, "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e") },
  { languages: ["lt", "lv"],
    model: file("lt-lv.tzf.gz", 36_807_639, "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991") },
  { languages: ["ku-Kurmanji", "ku-Sorani"],
    model: file("ku.tzf.gz", 36_787_172, "9036cad19914bbdef6e57e75632c397bfea8a38fa2c247ac07098deb73e4b04a") },
  { languages: ["tt", "ba"],
    model: file("tt-ba.tzf.gz", 37_754_690, "ef115fb5378a2dfed47504c39383fb64a57561fdc417044e1732a2959b7feb7c") },
  { languages: ["mn"],
    model: file("mn.tzf.gz", 36_715_471, "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295") },
  { languages: ["tg"],
    model: file("tg.tzf.gz", 36_742_404, "33eaf337b15c98673606e8865be06aa5847c329aed16fd623ac80cdf46592785") },
  { languages: ["tk"],
    model: file("tk.tzf.gz", 36_778_359, "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967") },
  { languages: ["am"],
    model: file("am.tzf.gz", 36_730_123, "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827") },
  { languages: ["be"],
    model: file("be.tzf.gz", 36_771_925, "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744") },
  { languages: ["bn"],
    model: file("bn.tzf.gz", 35_834_382, "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791") },
];

const byLanguage = new Map<string, { language: string; model: ModelFileSpec }>();
for (const { languages, model } of packs) {
  for (const language of languages) {
    const tag = language.toLowerCase().replaceAll("_", "-");
    const base = tag.split("-")[0]!;
    byLanguage.set(tag, { language, model });
    if (!byLanguage.has(base)) byLanguage.set(base, { language, model });
  }
}
export const tinyLanguages = packs.flatMap(({ languages }) => languages);

export function tinyLanguage(locales: readonly string[]) {
  for (const locale of locales) {
    const tag = locale.toLowerCase().replaceAll("_", "-");
    const base = tag.split("-")[0]!;
    const variant = base === "zh" && /^zh-(hant|tw|mo|hk)(-|$)/.test(tag) ? "zh-hant"
      : base === "nb" ? "no" : base === "nn" ? "no-nynorsk" : base === "ckb" ? "ku-sorani"
        : tag;
    const match = byLanguage.get(variant) ?? byLanguage.get(base);
    if (match) return match;
  }
  return byLanguage.get("en")!;
}
