import { initSatori, satori, type Font, type VNode } from "@cf-wasm/satori/others";
import yogaWasm from "@cf-wasm/satori/yoga.wasm";
import { initResvg, Resvg } from "@cf-wasm/resvg/others";
import resvgWasm from "@cf-wasm/resvg/resvg.wasm";
import monaMedium from "../../../packages/website/assets/og-fonts/MonaSans-Medium.ttf";
import monaHeavy from "../../../packages/website/assets/og-fonts/MonaSans-ExtraBold.ttf";
import stellaMark from "../../../packages/desktop-rune/public/stella-logo.svg";

export const OG_CARD_WIDTH = 1200;
export const OG_CARD_HEIGHT = 630;
export const OG_CARD_DESIGN = "1";
export const OG_PICTURE_MAX_BYTES = 4 * 1024 * 1024;

export type OgCard = {
  title: string;
  summary: string | null;
  kind: "app" | "view";
  picture: ArrayBuffer | null;
};

export type OgCardImage = { png: Uint8Array; complete: boolean };

let ready: Promise<unknown> | null = null;
const ensureRenderer = (): Promise<unknown> => {
  ready ??= Promise.all([initSatori(yogaWasm), initResvg(resvgWasm)]).catch((error: unknown) => {
    ready = null;
    throw error;
  });
  return ready;
};

const INK = "#0a0a0d";
const MUTED = "rgba(10,10,13,0.56)";
const ACCENT = "#703cff";
const PAD_X = 72;

type Style = Record<string, string | number>;
const h = (type: string, style: Style, children?: VNode["props"]["children"], props: Record<string, unknown> = {}): VNode => ({
  type,
  props: { ...props, style, ...(children === undefined ? {} : { children }) },
});

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const MARK_URI = `data:image/svg+xml;base64,${base64(new TextEncoder().encode(stellaMark))}`;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngSize = (bytes: Uint8Array): { width: number; height: number } | null => {
  if (bytes.length < 24 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 ? { width, height } : null;
};

const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef\p{Extended_Pictographic}]/u;
const visualLength = (text: string): number => {
  let units = 0;
  for (const char of text) units += WIDE.test(char) ? 1.85 : 1;
  return units;
};

const titleSize = (title: string, width: number, height: number): { size: number; lines: number } => {
  const units = visualLength(title);
  for (const size of [108, 96, 84, 74, 66, 58, 52]) {
    const lines = Math.ceil((units * size * 0.6) / width);
    if (lines * size * 1.06 <= height) return { size, lines };
  }
  return { size: 52, lines: Math.max(1, Math.floor(height / (52 * 1.06))) };
};

const localeOf = (text: string): string | undefined => {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja-JP";
  if (/\p{Script=Hangul}/u.test(text)) return "ko-KR";
  return undefined;
};

const card = (input: OgCard, picture: string | null): VNode => {
  const textWidth = picture ? 520 : OG_CARD_WIDTH - PAD_X * 2;
  const { size, lines: titleLines } = titleSize(input.title, textWidth, input.summary ? 250 : 360);
  const footer = h(
    "div",
    {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      width: textWidth,
      paddingTop: 22,
      borderTop: "1px solid rgba(10,10,13,0.12)",
      fontSize: 24,
      fontWeight: 500,
      letterSpacing: "-0.01em",
      color: MUTED,
    },
    [h("span", {}, `${input.kind === "app" ? "App" : "View"} · Made with Stella`), h("span", { color: ACCENT }, "stella.sh")],
  );
  const text = h(
    "div",
    { display: "flex", flexDirection: "column", width: textWidth, flexGrow: 1, minHeight: 0 },
    [
      h(
        "div",
        {
          display: "block",
          fontSize: size,
          fontWeight: 800,
          lineHeight: 1.04,
          letterSpacing: size > 70 ? "-0.045em" : "-0.035em",
          color: INK,
          wordBreak: "break-word",
          lineClamp: titleLines,
        },
        input.title,
      ),
      ...(input.summary
        ? [
            h(
              "div",
              {
                display: "block",
                marginTop: 26,
                fontSize: 30,
                fontWeight: 500,
                lineHeight: 1.34,
                letterSpacing: "-0.012em",
                color: MUTED,
                wordBreak: "break-word",
                lineClamp: 2,
              },
              input.summary,
            ),
          ]
        : []),
    ],
  );
  const brand = h("div", { display: "flex", alignItems: "center", gap: 14, fontSize: 32, fontWeight: 800, letterSpacing: "-0.02em", marginBottom: 46 }, [
    h("img", { width: 42, height: 42 }, undefined, { src: MARK_URI, width: 42, height: 42 }),
    h("span", {}, "Stella"),
  ]);
  const column = h("div", { display: "flex", flexDirection: "column", height: "100%", padding: `60px 0 52px ${PAD_X}px` }, [brand, text, footer]);
  const children: VNode[] = [column];
  if (picture) {
    children.push(
      h("div", { position: "absolute", left: 658, top: 70, width: 612, height: 508, borderRadius: 30, backgroundColor: "rgba(20,24,60,0.035)" }),
      h("div", { position: "absolute", left: 661, top: 67, width: 606, height: 505, borderRadius: 28, backgroundColor: "rgba(20,24,60,0.045)" }),
      h(
        "div",
        {
          position: "absolute",
          left: 664,
          top: 64,
          width: 600,
          height: 502,
          display: "flex",
          borderRadius: 26,
          overflow: "hidden",
          background: "#ffffff",
          border: "1px solid rgba(10,10,13,0.1)",
        },
        [h("img", { width: 600, height: 502, objectFit: "cover", objectPosition: "left top" }, undefined, { src: picture, width: 600, height: 502 })],
      ),
    );
  }
  const lang = localeOf(`${input.title} ${input.summary ?? ""}`);
  return h(
    "div",
    {
      position: "relative",
      display: "flex",
      width: OG_CARD_WIDTH,
      height: OG_CARD_HEIGHT,
      backgroundColor: "#ffffff",
      backgroundImage: picture
        ? "linear-gradient(90deg, #ffffff 0%, #ffffff 52%, #f1f2f6 100%)"
        : "radial-gradient(circle at 100% 0%, #f1effc 0%, #ffffff 46%)",
      fontFamily: "Mona Sans",
      color: INK,
    },
    children,
    lang ? { lang } : {},
  );
};

const GOOGLE_FAMILY: Record<string, string | string[]> = {
  "ja-JP": "Noto Sans JP",
  "ko-KR": "Noto Sans KR",
  "zh-CN": "Noto Sans SC",
  "zh-TW": "Noto Sans TC",
  "zh-HK": "Noto Sans HK",
  "th-TH": "Noto Sans Thai",
  "bn-IN": "Noto Sans Bengali",
  "ar-AR": "Noto Sans Arabic",
  "ta-IN": "Noto Sans Tamil",
  "ml-IN": "Noto Sans Malayalam",
  "he-IL": "Noto Sans Hebrew",
  "te-IN": "Noto Sans Telugu",
  devanagari: "Noto Sans Devanagari",
  kannada: "Noto Sans Kannada",
  symbol: ["Noto Sans Symbols", "Noto Sans Symbols 2"],
  math: "Noto Sans Math",
  unknown: "Noto Sans",
};

const CACHED_FETCH = { cf: { cacheTtl: 7 * 24 * 3600, cacheEverything: true } } as RequestInit;

// The Google Fonts CSS API serves TrueType (which satori reads, unlike WOFF2) to a client with no browser user agent.
let subsetCount = 0;
const googleFonts = async (family: string, text: string): Promise<Font[]> => {
  const name = `${family} ${++subsetCount}`;
  const query = (weights: string) =>
    `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}${weights}&text=${encodeURIComponent(text)}`;
  let css = await fetch(query(":wght@500;800"), CACHED_FETCH);
  if (!css.ok) css = await fetch(query(""), CACHED_FETCH);
  if (!css.ok) throw new Error(`fonts ${family}: ${css.status}`);
  const faces = [...(await css.text()).matchAll(/@font-face\s*\{([^}]*)\}/gu)].flatMap(([, body]) => {
    const src = /src:\s*url\(([^)]+)\)\s*format\(['"](?:truetype|opentype)['"]\)/u.exec(body!)?.[1];
    const weight = Number(/font-weight:\s*(\d+)/u.exec(body!)?.[1] ?? 400);
    return src ? [{ src, weight }] : [];
  });
  if (faces.length === 0) throw new Error(`fonts ${family}: no TrueType face`);
  return Promise.all(
    faces.map(async ({ src, weight }) => {
      const font = await fetch(src, CACHED_FETCH);
      if (!font.ok) throw new Error(`fonts ${family}: ${font.status}`);
      return { name, data: await font.arrayBuffer(), weight: weight as Font["weight"], style: "normal" as const };
    }),
  );
};

const twemojiCode = (emoji: string): string => {
  const points = [...emoji].map((char) => char.codePointAt(0)!.toString(16));
  return (emoji.includes("\u200d") ? points : points.filter((point) => point !== "fe0f")).join("-");
};

const emojiImage = async (emoji: string): Promise<string> => {
  const response = await fetch(`https://cdn.jsdelivr.net/gh/jdecked/twemoji@15.1.0/assets/svg/${twemojiCode(emoji)}.svg`, CACHED_FETCH);
  if (!response.ok) throw new Error(`emoji ${twemojiCode(emoji)}: ${response.status}`);
  return `data:image/svg+xml;base64,${base64(new Uint8Array(await response.arrayBuffer()))}`;
};

export const renderOgCard = async (input: OgCard): Promise<OgCardImage> => {
  await ensureRenderer();
  let complete = true;
  const pictureBytes = input.picture ? new Uint8Array(input.picture) : null;
  const picture = pictureBytes && pngSize(pictureBytes) ? `data:image/png;base64,${base64(pictureBytes)}` : null;
  const svg = await satori(card(input, picture), {
    width: OG_CARD_WIDTH,
    height: OG_CARD_HEIGHT,
    fonts: [
      { name: "Mona Sans", data: monaMedium, weight: 500, style: "normal" },
      { name: "Mona Sans", data: monaHeavy, weight: 800, style: "normal" },
    ],
    loadAdditionalAsset: async (code, segment) => {
      try {
        if (code === "emoji") return await emojiImage(segment);
        const family = GOOGLE_FAMILY[code.split("|").find((candidate) => candidate in GOOGLE_FAMILY) ?? "unknown"]!;
        const families = Array.isArray(family) ? family : [family];
        return (await Promise.all(families.map((name) => googleFonts(name, segment)))).flat();
      } catch (error) {
        complete = false;
        console.warn(JSON.stringify({ event: "og_asset_failed", code, message: error instanceof Error ? error.message : String(error) }));
        return [];
      }
    },
  });
  const resvg = await Resvg.async(svg, { fitTo: { mode: "width", value: OG_CARD_WIDTH } });
  try {
    const image = resvg.render();
    try {
      return { png: image.asPng(), complete };
    } finally {
      image.free();
    }
  } finally {
    resvg.free();
  }
};