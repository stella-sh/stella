// Stella's standalone inference engines (stella.sh/engines and /engines.md).
// Every number here is copied from a verified source: each engine's public
// README at its released head (stella-imagesr2: "Verified Same-GPU Benchmarks",
// RTX 5090 and 4090 rows only; stella-krea2, stella-acestep, stella-h3 and
// stella-ming-image: their same-session tables vs ComfyUI, including the
// libstella rounds of 2026-12-06/07 (Krea 2's 575 W session, H3 Image round 2,
// Pika-H3-Flex, ACE-Step's libstella round); stella-moss-image: its round-5
// end-to-end table vs ComfyUI) and, for
// stella-qwen4, its public README (round 2), backed by the round-2 proof in Drive
// Documents/stella-qwen4/round2/ and its lane READMEs. Don't add a
// number that isn't in those, and don't round them. Never claim stella-qwen4
// beats NInfer: it is behind on decode, on NInfer's drafting workloads and on
// long prefill. 356.7 tok/s, 58.8 tok/s (SSD), "5.3x" and "14.5x" are withdrawn.

// Copy that carries a measured number is a template here: the sentence uses
// {name} placeholders and the figures sit next to it in a params object, so the
// page's translations (i18n/messages/en/engines.ts projects these templates)
// fill in the same verified values instead of retyping them.

import { fmt, type Params } from "@/i18n/format";

export const ENGINES_PATH = "/engines";
export const GOMODEL_URL = "https://gomodel.ai";

const GH = "https://github.com/stella-sh";

/** The shared CUDA core six of the engines build on (all but stella-qwen4). */
export const LIBSTELLA_URL = `${GH}/libstella`;

export type EngineLinkKind = "github" | "huggingFace" | "comfyNode" | "binaries";

/** Link labels by kind (the English for /engines.md; the page reads its namespace). */
export const ENGINE_LINK_LABELS: Record<EngineLinkKind, string> = {
  github: "GitHub",
  huggingFace: "Hugging Face",
  comfyNode: "ComfyUI node",
  binaries: "Binaries",
};

export type EngineLink = { kind: EngineLinkKind; label: string; href: string };

const link = (kind: EngineLinkKind, href: string): EngineLink => ({ kind, label: ENGINE_LINK_LABELS[kind], href });

export type EngineIndexRow = {
  id: string;
  name: string;
  model: string;
  kind: string;
  platforms: string;
  code: string;
};

/** A same-card head-to-head: Stella vs a named baseline, seconds and GPU memory. */
export type HeadToHead = {
  card: string;
  stella: { s: string; mem: string };
  base: { s: string; mem: string };
  /** "faster" or "slower", with the ratio as measured (or base ÷ Stella). */
  result: { win: boolean; ratio: string };
  /** Set when the baseline isn't ComfyUI but the table's `altBaseline`. */
  altBase?: boolean;
};

export type HeadToHeadTable = {
  /** Key of this table's copy in the `engines` message namespace. */
  id: "krea2" | "acestep" | "h3Video" | "h3Image" | "ming";
  title?: string;
  unit: string;
  unitParams?: Params;
  /** Unit of the GPU memory figures, as the engine's README reports them. */
  mem: "GiB" | "MiB";
  rows: HeadToHead[];
  note: string;
  noteParams?: Params;
  /** The other named baseline, for rows marked `altBase`. */
  altBaseline?: string;
};

export const ENGINE_INDEX: EngineIndexRow[] = [
  { id: "imagesr2", name: "stella-imagesr2", model: "Kandinsky ImageSR 2.0", kind: "Image upscaling", platforms: "Linux, Windows", code: `${GH}/stella-imagesr2` },
  { id: "krea2", name: "stella-krea2", model: "Krea 2 Turbo and Raw", kind: "Image generation", platforms: "Linux, Windows", code: `${GH}/stella-krea2` },
  { id: "acestep", name: "stella-acestep", model: "ACE-Step 1.5 XL Turbo", kind: "Music", platforms: "Linux, Windows", code: `${GH}/stella-acestep` },
  { id: "h3", name: "stella-h3", model: "MiniMax H3 and H3 Image", kind: "Video and images", platforms: "Linux, Windows", code: `${GH}/stella-h3` },
  { id: "ming-image", name: "stella-ming-image", model: "Ming-Image-0.2-Design", kind: "Image generation", platforms: "Linux, Windows", code: `${GH}/stella-ming-image` },
  { id: "moss-image", name: "stella-moss-image", model: "MOSS-Image", kind: "Image generation", platforms: "Linux, Windows", code: `${GH}/stella-moss-image` },
  { id: "qwen4", name: "stella-qwen4", model: "Qwen4-35B-A3B", kind: "Language model", platforms: "Linux, Windows, macOS", code: `${GH}/stella-qwen4` },
];

export const ENGINE_LINKS: Record<string, EngineLink[]> = {
  imagesr2: [
    link("github", `${GH}/stella-imagesr2`),
    link("huggingFace", "https://huggingface.co/stella-sh/stella-imagesr2"),
    link("comfyNode", `${GH}/ComfyUI-Stella-ImageSR2`),
  ],
  krea2: [link("github", `${GH}/stella-krea2`), link("comfyNode", `${GH}/ComfyUI-Stella-Krea2`)],
  acestep: [link("github", `${GH}/stella-acestep`), link("comfyNode", `${GH}/ComfyUI-Stella-ACEStep`)],
  h3: [link("github", `${GH}/stella-h3`), link("comfyNode", `${GH}/stella-h3/tree/master/comfyui`)],
  "ming-image": [link("github", `${GH}/stella-ming-image`), link("comfyNode", `${GH}/ComfyUI-Stella-Ming-Image`)],
  "moss-image": [link("github", `${GH}/stella-moss-image`), link("comfyNode", `${GH}/ComfyUI-Stella-MOSS-Image`)],
  qwen4: [
    link("github", `${GH}/stella-qwen4`),
    link("huggingFace", "https://huggingface.co/stella-sh/stella-qwen4"),
    link("binaries", `${GH}/stella-qwen4/releases/tag/r2`),
  ],
};

// ---------- stella-imagesr2 (public README, RTX 5090 + RTX 4090 rows) ----------

export const IMAGESR2_LINKS = ENGINE_LINKS.imagesr2!;

export const IMAGESR2_REGISTRY = "comfyui-stella-imagesr2";

export type Imagesr2Pipeline = "official" | "original" | "fast";

export const IMAGESR2_PIPELINES: Record<Imagesr2Pipeline, string> = {
  official: "Official PyTorch BF16",
  original: "Stella original",
  fast: "Stella fast",
};

/** RTX 5090, 2048² image: the headline bars. */
export const IMAGESR2_BARS = (
  [
    { pipeline: "official", value: 4.34, display: "4.34 s", us: false },
    { pipeline: "original", value: 2.1, display: "2.10 s", us: true },
    { pipeline: "fast", value: 0.38, display: "0.380 s", us: true },
  ] as const
).map((bar) => ({ ...bar, label: IMAGESR2_PIPELINES[bar.pipeline] }));

export type Imagesr2Row = {
  card: string;
  pipeline: Imagesr2Pipeline;
  us: boolean;
  s2k: string;
  s4k: string;
  x2k?: string;
  x4k?: string;
};

export const IMAGESR2_ROWS: Imagesr2Row[] = [
  { card: "RTX 5090", pipeline: "official", us: false, s2k: "4.34 s", s4k: "12.2 s" },
  { card: "RTX 5090", pipeline: "original", us: true, s2k: "2.10 s", s4k: "5.90 s", x2k: "2.07×", x4k: "2.07×" },
  { card: "RTX 5090", pipeline: "fast", us: true, s2k: "0.380 s", s4k: "1.60 s", x2k: "11.42×", x4k: "7.64×" },
  { card: "RTX 4090", pipeline: "official", us: false, s2k: "5.92 s", s4k: "16.8 s" },
  { card: "RTX 4090", pipeline: "original", us: true, s2k: "2.79 s", s4k: "7.79 s", x2k: "2.12×", x4k: "2.15×" },
  { card: "RTX 4090", pipeline: "fast", us: true, s2k: "0.999 s", s4k: "4.29 s", x2k: "5.93×", x4k: "3.90×" },
];

export const IMAGESR2_PRESETS =
  "original keeps the stock weights with no quantization and the official tiling. fast quantizes for the card (NVFP4 on the 5090, FP8 on the 4090, INT8 on the 3090) and also runs on 8 GB cards, with its tiles capped to what fits (1408² on an 8 GB RTX 3070 or 4060).";

export const IMAGESR2_METHOD =
  "Wall time from an RGB image in memory to the finished image, median of {runs} warm runs, on Linux. Baseline: the official Kandinsky ImageSR 2.0 PyTorch BF16 pipeline (eager), run on the same card in the same session, measured {date} on rented cards (RTX 5090 at {power5090}, RTX 4090 at {power4090}).";

export const IMAGESR2_METHOD_PARAMS: Params = { runs: 5, date: "2026-12-06", power5090: "575 W", power4090: "410 W" };

// ---------- vs ComfyUI (each engine's README: same card, same session) ----------

const r = (card: string, stella: string, base: string, result: string, altBase?: boolean): HeadToHead => {
  const [ss, sm] = stella.split(" / ");
  const [bs, bm] = base.split(" / ");
  const [word, ratio] = result.split(" ");
  return { card, stella: { s: ss!, mem: sm! }, base: { s: bs!, mem: bm! }, result: { win: word === "Win", ratio: ratio! }, altBase };
};

export const KREA2: HeadToHeadTable = {
  id: "krea2",
  unit: "Seconds per image, {size}, {steps} steps",
  unitParams: { size: "1024²", steps: 8 },
  mem: "GiB",
  rows: [
    r("RTX 5090 · fp8", "3.36 / 17.90", "3.85 / 19.16", "Win 1.15×"),
    r("RTX 4090 · fp8", "4.34 / 17.83", "5.79 / 18.89", "Win 1.33×"),
    r("RTX 3090 · int8 vs fp8", "10.15 / 17.94", "16.61 / 18.92", "Win 1.64×"),
    r("RTX 5070 12 GB · fp8", "9.59 / 11.39", "12.33 / 11.94", "Win 1.28×"),
    r("RTX 3060 12 GB · int8 vs fp8", "25.62 / 11.52", "41.48 / 11.85", "Win 1.62×"),
    r("RTX 5060 Ti 8 GB · fp8", "13.47 / 7.20", "17.96 / 7.94", "Win 1.33×"),
    r("RTX 3070 8 GB (270 W) · int8 vs fp8", "18.65 / 7.51", "29.00 / 7.97", "Win 1.55×"),
    r("RTX 5090 · int8 vs int8_convrot", "2.102 / 22.82", "2.694 / 19.54", "Win 1.28×"),
    r("RTX 5090 · mxfp8 vs fp8_scaled", "2.503 / 24.06", "3.732 / 19.35", "Win 1.49×"),
  ],
  note: "The first seven rows ran against ComfyUI {comfyVersion}'s default fp8 graph, engine {engineCommit}; full quality (unquantized weights) took Stella {full5090} (5090), {full4090} (4090) and {full3090} (3090) in that session. The last two rows are a later 5090 session at {laterPower} against ComfyUI's faster int8_convrot and fp8_scaled graphs; there int8_convrot also beat Stella's full-quality preset ({comfyInt8} vs {stellaFull} s). Stella's int8 is closer to the official BF16 image (LPIPS {lpipsStella} vs {lpipsComfy}).",
  noteParams: {
    comfyVersion: "v0.47.0",
    engineCommit: "d2c2f8c",
    full5090: "3.50 s",
    full4090: "5.31 s",
    full3090: "10.70 s",
    laterPower: "575 W",
    comfyInt8: "2.694",
    stellaFull: "3.542",
    lpipsStella: "0.0702",
    lpipsComfy: "0.0745",
  },
};

export const ACESTEP: HeadToHeadTable = {
  id: "acestep",
  unit: "Seconds per song",
  mem: "GiB",
  rows: [
    r("RTX 5090 · 60 s song · full", "0.342 / 11.972", "1.174 / 16.731", "Win 3.43×"),
    r("RTX 5090 · 180 s song · full", "1.043 / 12.192", "2.168 / 26.483", "Win 2.08×"),
    r("RTX 5090 · 60 s song · fp8", "0.302 / 8.569", "1.249 / 12.044", "Win 4.14×"),
    r("RTX 5090 · 180 s song · fp8", "0.872 / 8.782", "2.214 / 21.796", "Win 2.54×"),
  ],
  note: "int8 is the fastest preset: {int8Time} per {songLength} song on the 5090. It also runs on 8 GB cards: RTX 4060 Ti {time4060Ti} at {mem4060Ti} on Linux, RTX 4060 {time4060} at {mem4060} on Windows. No ComfyUI run on those cards.",
  noteParams: {
    int8Time: "0.250 s",
    songLength: "60 s",
    time4060Ti: "1.434 s",
    mem4060Ti: "6.15 GiB",
    time4060: "1.93 s",
    mem4060: "6.12 GiB",
  },
};

export const H3_VIDEO: HeadToHeadTable = {
  id: "h3Video",
  title: "H3 video",
  unit: "Seconds per {clip} clip, {resolution}, {steps} steps",
  unitParams: { clip: "5 s", resolution: "480p", steps: 50 },
  mem: "GiB",
  rows: [
    r("RTX 5090 · full", "216.5 / 28.5", "275.5 / 29.1", "Win 1.27×"),
    r("RTX 5090 · fp8", "148.4 / 30.1", "225.1 / 27.4", "Win 1.52×"),
    r("RTX 4090 · full", "365.8 / 22.7", "409.0 / 21.1", "Win 1.12×"),
    r("RTX 4090 · fp8", "213.5 / 22.1", "310.0 / 22.3", "Win 1.45×"),
    r("RTX 5090 · Pika-H3-Flex 1344×768, 6 steps · full", "149.2 / 31.6", "169.0 / 22.7", "Win 1.13×", true),
  ],
  altBaseline: "Pika's official Diffusers recipe",
  note: "The 4090 fp8 row's ComfyUI run was on another 4090 host. The Pika-H3-Flex row is against Pika's official Diffusers recipe, not ComfyUI, and isn't in the ComfyUI count. Needs about {systemRam} GiB of system RAM ({peakRss} GiB peak process RSS in low-RAM mode). int8 is faster still: {int8Time5090} (5090), {int8Time4090} (4090). Pika-H3-Flex int8 takes {pikaInt8} ({pikaRatio} faster than Pika's recipe); streaming its weights from disk cuts peak RAM to {diskRam} GiB.",
  noteParams: { systemRam: "88–99", peakRss: "61.9", int8Time5090: "131.7 s", int8Time4090: "180.8 s", pikaInt8: "96.7 s", pikaRatio: "1.75×", diskRam: "13.4" },
};

export const H3_IMAGE: HeadToHeadTable = {
  id: "h3Image",
  title: "H3 Image",
  unit: "Seconds per image, new prompt, {size} on the {canvas} canvas, {steps} steps",
  unitParams: { size: "1024²", canvas: "2048²", steps: 6 },
  mem: "GiB",
  rows: [
    r("RTX 5090 · int8", "3.138 / 30.43", "3.772 / 31.84", "Win 1.20×"),
    r("RTX 4090 · int8", "4.954 / 23.07", "9.02 / 23.96", "Win 1.82×"),
  ],
  note: "Stella's int8 stays closer to the full-quality image (LPIPS {lpipsStella} vs ComfyUI's {lpipsComfy} on the 5090) and uses {ramSaved} GiB less system RAM. Full quality: Stella {full5090} (5090), {full4090} (4090); ComfyUI's repack has no full-precision text encoder, so it doesn't run the model at official precision out of the box.",
  noteParams: { lpipsStella: "0.1073", lpipsComfy: "0.1275", ramSaved: "18–20", full5090: "6.580 s", full4090: "10.163 s" },
};

export const MING: HeadToHeadTable = {
  id: "ming",
  unit: "Seconds per image, {size}, {steps} steps",
  unitParams: { size: "1024²", steps: 12 },
  mem: "MiB",
  rows: [
    r("RTX 5090 · full vs BF16", "2.48 / 31,754", "4.19 / 31,958", "Win 1.69×"),
    r("RTX 4090 · full vs BF16", "3.57 / 23,156", "8.09 / 24,074", "Win 2.27×"),
    r("RTX 3090 · full vs BF16", "7.04 / 23,191", "14.02 / 24,115", "Win 1.99×"),
    r("RTX 5090 · int8", "1.51 / 17,686", "2.10 / 27,754", "Win 1.39×"),
    r("RTX 4060 Ti 16 GB · int8", "7.20 / 15,091", "9.91 / 15,995", "Win 1.38×"),
    r("RTX 3060 12 GB · int8", "11.58 / 11,009", "16.43 / 11,895", "Win 1.42×"),
  ],
  note: "ComfyUI's closest setups: “BF16” keeps its DiT in BF16 with an int8 text encoder; int8 rows use its faster int8 option on each card. Stella's images are closer to the official output (LPIPS {lpipsFull} full and {lpipsInt8} int8 on the 5090, vs {comfyLpipsFull} and {comfyLpipsInt8}).",
  noteParams: { lpipsFull: "0.104", lpipsInt8: "0.120", comfyLpipsFull: "0.173", comfyLpipsInt8: "0.236" },
};

export const COMFY_TABLES = [KREA2, ACESTEP, H3_VIDEO, H3_IMAGE, MING];

/** stella-moss-image: its README's round-5 end-to-end runs give ranges, so it is a note rather than a head-to-head row. */
export const MOSS_NOTE =
  "RTX 5090, {size}, {steps} steps, text encoding included, same session: Stella int8 {stellaInt8} per image vs {comfyInt8} for ComfyUI running Comfy-Org's INT8 repack; full quality (lossless) {full}. On an RTX 4090: int8 {stellaInt8On4090} vs ComfyUI {comfyOn4090}. A noise option draws the same starting noise on Linux and Windows, so a seed gives the same image on both. Stella's int8 is also closer to ComfyUI's own BF16 image (LPIPS {lpipsStella} vs {lpipsComfy}). ComfyUI ran slower on that 4090 host than in the session before, where it was {prevStella} vs {prevComfy}.";

export const MOSS_NOTE_PARAMS: Params = {
  size: "1024²",
  steps: 50,
  stellaInt8: "9.67–9.74 s",
  comfyInt8: "11.40–11.55 s",
  full: "24.41 s",
  stellaInt8On4090: "13.34–13.38 s",
  comfyOn4090: "17.55 s",
  lpipsStella: "0.060",
  lpipsComfy: "0.107",
  prevStella: "13.88 s",
  prevComfy: "14.19 s",
};

/** Counts only rows whose baseline is ComfyUI (rows marked altBase use another baseline). */
export function tally(tables: HeadToHeadTable[]) {
  let wins = 0;
  let losses = 0;
  let other = 0;
  for (const t of tables) {
    for (const row of t.rows) {
      if (row.altBase) other++;
      else if (row.result.win) wins++;
      else losses++;
    }
  }
  return { wins, losses, total: wins + losses, other };
}

export const COMFY_METHOD =
  "Baseline: ComfyUI running Comfy-Org's repack of the same model, on the same card in the same session (one H3 row on a second host of the same card, noted), a new prompt each run, text encoding included. Each row compares the same quality level (full with full, compressed with compressed); “int8 vs fp8” rows set Stella's int8 against ComfyUI's fp8. Memory is peak GPU memory.";

// ---------- stella-qwen4 (round-2 proof, December 2026) ----------

export const QWEN4_FACTS =
  "Linux, Windows and macOS (Metal) · a CLI plus a shared library, under {size} per platform; no CUDA toolkit or Python at inference time";

export const QWEN4_FACTS_PARAMS: Params = { size: "1.5 MB" };

export type Qwen4Hold = {
  value: string;
  unit: string;
  label: string;
  labelParams?: Params;
  detail: string;
  detailParams?: Params;
};

export const QWEN4_HOLDS: Qwen4Hold[] = [
  {
    value: "203.4",
    unit: "ms",
    label: "{prompt} prompt prefill · RTX 5090 at {power}",
    labelParams: { prompt: "4K", power: "575 W" },
    detail: "prefill, not time to first token · {rate} prompt tok/s",
    detailParams: { rate: "20,032" },
  },
  {
    value: "38–62",
    unit: "tok/s",
    label: "{vram} of VRAM + {nvme} NVMe",
    labelParams: { vram: "5.5 GB", nvme: "13.7 GB/s" },
    detail: "on a 32 GB RTX 5090 capped to {vram}; {prompt} prompt: first token in {firstToken}",
    detailParams: { vram: "5.5 GB", prompt: "4K", firstToken: "1.86 s" },
  },
  {
    value: "6.0–7.9",
    unit: "tok/s",
    label: "{mode} mode, tested on a 24 GB MacBook Air M4",
    labelParams: { mode: "8 GB" },
    detail: "{prompt} prompt: first token in {firstToken}",
    detailParams: { prompt: "4K", firstToken: "29.6 s" },
  },
  {
    value: "15–25",
    unit: "tok/s",
    label: "MacBook Air M4, 24 GB",
    detail: "{prompt} prompt: first token in {firstToken}",
    detailParams: { prompt: "4K", firstToken: "27.3 s" },
  },
];

export type Qwen4Result = "win" | "tie" | "loss";

/** How a qwen4 row reads: "Win", "Win {margin}", "Tie" or "Behind {margin}". */
export const QWEN4_STATUS = {
  win: "Win",
  winBy: "Win {margin}",
  tie: "Tie",
  behindBy: "Behind {margin}",
};

export type Qwen4Row = {
  area: string;
  areaParams?: Params;
  us: string;
  them: string;
  result: Qwen4Result;
  /** How far ahead or behind, as measured. */
  margin?: string;
};

export const QWEN4_5090: Qwen4Row[] = [
  { area: "Decode, no draft, short prompt", us: "317.6 tok/s at 400 W", them: "Basalt 312–313 at 400 W", result: "win" },
  { area: "Decode, no draft, {context} context", areaParams: { context: "7.7K / 64K" }, us: "306.6 / 296.3 tok/s", them: "NInfer 338.8 / 330", result: "loss", margin: "~10%" },
  { area: "Drafting, {context} context / prose", areaParams: { context: "126K" }, us: "633 / 399 tok/s", them: "Basalt 608 / 385", result: "win" },
  { area: "Drafting, structured output", us: "1,056 tok/s", them: "Basalt 1,060", result: "tie" },
  { area: "Drafting, conversation / copy-edit", us: "462 / 830 tok/s", them: "Basalt 469 / NInfer 860", result: "loss", margin: "1.5–3.5%" },
  { area: "Drafting, Basalt's short / coding / long output", us: "479 / 467 / 868 tok/s", them: "Basalt 498 / 524 / 928", result: "loss", margin: "4–11%" },
  { area: "Drafting, NInfer's JSONL {jsonl} / needle {needle}", areaParams: { jsonl: "8K", needle: "7.7K" }, us: "1,021 / 432 tok/s", them: "NInfer 1,289 / 568", result: "loss", margin: "21–24%" },
  { area: "First token, {prompt} prompt", areaParams: { prompt: "5.9K" }, us: "~0.31 s", them: "Basalt 379 ms", result: "win", margin: "1.2×" },
  { area: "Prefill, {prompt} prompt", areaParams: { prompt: "7.7K" }, us: "370 ms · 20,753 tok/s", them: "NInfer 0.17 s · 45,728 tok/s", result: "loss", margin: "2.2×" },
  { area: "Prefill, {prompt} prompt", areaParams: { prompt: "32K" }, us: "1.742 s · 18,849 tok/s", them: "Basalt 31,173 tok/s", result: "loss", margin: "1.65×" },
  { area: "Prefill, {prompt} prompt", areaParams: { prompt: "64.5K" }, us: "3.516 s", them: "NInfer 1.64 s", result: "loss", margin: "2.15×" },
];

/** A row's status line, from `templates` (the English by default). */
export function qwen4Status(row: Qwen4Row, templates: typeof QWEN4_STATUS = QWEN4_STATUS): string {
  if (row.result === "tie") return templates.tie;
  if (row.result === "win") return row.margin ? fmt(templates.winBy, { margin: row.margin }) : templates.win;
  return fmt(templates.behindBy, { margin: row.margin ?? "" });
}

export const QWEN4_EXACT =
  "Drafting (DFlash2, MTP2 or the automatic choice between them) is exact: the same tokens as no draft at the same seed.";

export const QWEN4_METHOD =
  "Measured in December 2026 on rented RTX 5090s ({power}) and a 24 GB MacBook Air M4 that had other work running. Competitor numbers are theirs, as published on their own machines; we ran none of their code. Low VRAM: bare-metal Linux RTX 5090, a cold process each run reading experts with O_DIRECT from a {nvme} NVMe; no rival publishes a measured number for this tier. On the same Mac, LookAtMyQuant's MLX runtime ran at {mlxRate} tok/s with a {mlxFirstToken} {prompt} first token. Physical 8 GB Macs and low-VRAM cards have not been tested. Quality per bit is unresolved: our {bits}-bit lut3_gptq pack, dequantized to BF16 and served in vLLM, recovers {recovery} on AIME25 and GPQA-Diamond only, where GSQ-RCO publishes {rivalRecovery} for its {rivalBits}-bit IQ3_XXS. That score is not for the q4_g32 pack in the speed table, and wasn't run through this engine.";

export const QWEN4_METHOD_PARAMS: Params = {
  power: "400–575 W",
  nvme: "13.7 GB/s",
  mlxRate: "3.53–3.77",
  mlxFirstToken: "106.2 s",
  prompt: "4K",
  bits: "3.455",
  recovery: "97.7%",
  rivalRecovery: "99.2%",
  rivalBits: "3.25",
};
// ---------- Markdown (/engines.md) ----------

function mdTable(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

function h2hMarkdown(t: HeadToHeadTable): string {
  const rows = t.rows.map((row) => [
    row.card,
    `${row.stella.s} s / ${row.stella.mem} ${t.mem}`,
    `${row.base.s} s / ${row.base.mem} ${t.mem}${row.altBase ? ` (${t.altBaseline})` : ""}`,
    `${row.result.ratio} ${row.result.win ? "faster" : "slower"}`,
  ]);
  return [`${t.title ? `**${t.title}.** ` : ""}${fmt(t.unit, t.unitParams)}.`, "", mdTable(["Card · precision", "Stella", "ComfyUI", "Stella is"], rows), "", fmt(t.note, t.noteParams)].join("\n");
}

function linksMarkdown(id: string): string {
  return (ENGINE_LINKS[id] ?? []).map((l) => `- ${l.label}: ${l.href}`).join("\n");
}

export function renderEnginesMarkdown(abs: (path: string) => string): string {
  const t = tally(COMFY_TABLES);
  return `# Stella engines

> Markdown version of ${abs(ENGINES_PATH)} for agents and LLMs.
> Standalone C++/CUDA inference engines for open models, built by the Stella team (FROMYOU, LLC). All seven are public on GitHub, and each one is measured against a named baseline.

${mdTable(
  ["Engine", "Model", "Does", "Runs on", "Code"],
  ENGINE_INDEX.map((e) => [e.name, e.model, e.kind, e.platforms, e.code]),
)}

Every measured run, Stella's and everyone else's: ${GOMODEL_URL}

All but stella-qwen4 build on libstella, our shared open-source CUDA core (Apache-2.0): ${LIBSTELLA_URL}

## Against the official pipeline

### stella-imagesr2

Upscaler for Kandinsky ImageSR 2.0, with the stock weights. One multi-GPU binary per OS (RTX 3090, 4090, 5090 and H100); Windows runtime verified on the 5090 only.

${linksMarkdown("imagesr2")} (Comfy Registry: \`${IMAGESR2_REGISTRY}\`)

${mdTable(
  ["Card", "Pipeline", "2048² image", "4096² image"],
  IMAGESR2_ROWS.map((row) => [
    row.card,
    IMAGESR2_PIPELINES[row.pipeline],
    row.x2k ? `${row.s2k} (${row.x2k})` : row.s2k,
    row.x4k ? `${row.s4k} (${row.x4k})` : row.s4k,
  ]),
)}

${IMAGESR2_PRESETS} ${fmt(IMAGESR2_METHOD, IMAGESR2_METHOD_PARAMS)}

## Against ComfyUI

${t.losses ? `Stella is faster in ${t.wins} and slower in ${t.losses} of the ${t.total} same-card head-to-heads against ComfyUI below` : `Stella is faster in all ${t.total} same-card head-to-heads against ComfyUI below`}${t.other ? `, plus ${t.other} against another named baseline` : ""}. ${COMFY_METHOD}

### stella-krea2

Image generation for Krea 2 Turbo and Krea 2 Raw. Linux and Windows.

${linksMarkdown("krea2")}

${h2hMarkdown(KREA2)}

### stella-acestep

Music generation for ACE-Step 1.5 XL Turbo. Linux and Windows.

${linksMarkdown("acestep")}

${h2hMarkdown(ACESTEP)}

### stella-h3

Video and image generation for MiniMax H3 and H3 Image. Linux and Windows. The ComfyUI nodes live in the repo's comfyui folder.

${linksMarkdown("h3")}

${h2hMarkdown(H3_VIDEO)}

${h2hMarkdown(H3_IMAGE)}

### stella-ming-image

Text-to-image for Ming-Image-0.2-Design, about 1 MP at aspect ratios from 1:4 to 4:1. Linux and Windows; an int8 tier runs on 12 and 16 GB cards.

${linksMarkdown("ming-image")}

${h2hMarkdown(MING)}

### stella-moss-image

Text-to-image for MOSS-Image. Linux and Windows.

${linksMarkdown("moss-image")}

${fmt(MOSS_NOTE, MOSS_NOTE_PARAMS)}

## Against the fastest published LLM engines

### stella-qwen4

Language model engine for Qwen4-35B-A3B. ${fmt(QWEN4_FACTS, QWEN4_FACTS_PARAMS)}.

${linksMarkdown("qwen4")}

${QWEN4_HOLDS.map((h) => `- ${fmt(h.label, h.labelParams)}: ${h.value} ${h.unit} (${fmt(h.detail, h.detailParams)})`).join("\n")}

On an RTX 5090:

${mdTable(["", "Stella", "Best published", ""], QWEN4_5090.map((row) => [fmt(row.area, row.areaParams), row.us, row.them, qwen4Status(row)]))}

${QWEN4_EXACT} ${fmt(QWEN4_METHOD, QWEN4_METHOD_PARAMS)}

Get Stella, the AI assistant for your computer: ${abs("/download")}
`;
}