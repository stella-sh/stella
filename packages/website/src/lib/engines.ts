// Stella's standalone inference engines (stella.sh/engines and /engines.md).
// Every number here is copied from a verified source: each engine's public
// README at its released head (stella-imagesr2: "Verified Same-GPU Benchmarks",
// RTX 5090 and 4090 rows only; stella-krea2, stella-acestep, stella-h3 and
// stella-ming-image: their same-session tables vs ComfyUI; stella-moss-image:
// its round-5 end-to-end table vs ComfyUI) and, for
// stella-qwen4, its public README (round 2), backed by the round-2 proof in Drive
// Documents/stella-qwen4/round2/ and its lane READMEs. Don't add a
// number that isn't in those, and don't round them. Never claim stella-qwen4
// beats NInfer: it is behind on decode, on NInfer's drafting workloads and on
// long prefill. 356.7 tok/s, 58.8 tok/s (SSD), "5.3x" and "14.5x" are withdrawn.

export const ENGINES_PATH = "/engines";
export const GOMODEL_URL = "https://gomodel.ai";

const GH = "https://github.com/stella-sh";

export type EngineLink = { label: string; href: string };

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
  /** Set when the baseline isn't ComfyUI. */
  baseNote?: string;
};

export type HeadToHeadTable = {
  title?: string;
  unit: string;
  /** Unit of the GPU memory figures, as the engine's README reports them. */
  mem: "GiB" | "MiB";
  rows: HeadToHead[];
  note: string;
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
    { label: "GitHub", href: `${GH}/stella-imagesr2` },
    { label: "Hugging Face", href: "https://huggingface.co/stella-sh/stella-imagesr2" },
    { label: "ComfyUI node", href: `${GH}/ComfyUI-Stella-ImageSR2` },
  ],
  krea2: [
    { label: "GitHub", href: `${GH}/stella-krea2` },
    { label: "ComfyUI node", href: `${GH}/ComfyUI-Stella-Krea2` },
  ],
  acestep: [
    { label: "GitHub", href: `${GH}/stella-acestep` },
    { label: "ComfyUI node", href: `${GH}/ComfyUI-Stella-ACEStep` },
  ],
  h3: [
    { label: "GitHub", href: `${GH}/stella-h3` },
    { label: "ComfyUI node", href: `${GH}/stella-h3/tree/master/comfyui` },
  ],
  "ming-image": [
    { label: "GitHub", href: `${GH}/stella-ming-image` },
    { label: "ComfyUI node", href: `${GH}/ComfyUI-Stella-Ming-Image` },
  ],
  "moss-image": [
    { label: "GitHub", href: `${GH}/stella-moss-image` },
    { label: "ComfyUI node", href: `${GH}/ComfyUI-Stella-MOSS-Image` },
  ],
  qwen4: [
    { label: "GitHub", href: `${GH}/stella-qwen4` },
    { label: "Hugging Face", href: "https://huggingface.co/stella-sh/stella-qwen4" },
    { label: "Binaries", href: `${GH}/stella-qwen4/releases/tag/r2` },
  ],
};

// ---------- stella-imagesr2 (public README, RTX 5090 + RTX 4090 rows) ----------

export const IMAGESR2_LINKS = ENGINE_LINKS.imagesr2!;

export const IMAGESR2_REGISTRY = "comfyui-stella-imagesr2";

/** RTX 5090, 2048² image: the headline bars. */
export const IMAGESR2_BARS = [
  { label: "Official PyTorch BF16", value: 4.34, display: "4.34 s", us: false },
  { label: "Stella original", value: 2.1, display: "2.10 s", us: true },
  { label: "Stella fast", value: 0.38, display: "0.380 s", us: true },
] as const;

export type Imagesr2Row = {
  card: string;
  pipeline: string;
  us: boolean;
  s2k: string;
  s4k: string;
  x2k?: string;
  x4k?: string;
};

export const IMAGESR2_ROWS: Imagesr2Row[] = [
  { card: "RTX 5090", pipeline: "Official PyTorch BF16", us: false, s2k: "4.34 s", s4k: "12.2 s" },
  { card: "RTX 5090", pipeline: "Stella original", us: true, s2k: "2.10 s", s4k: "5.90 s", x2k: "2.07×", x4k: "2.07×" },
  { card: "RTX 5090", pipeline: "Stella fast", us: true, s2k: "0.380 s", s4k: "1.60 s", x2k: "11.42×", x4k: "7.64×" },
  { card: "RTX 4090", pipeline: "Official PyTorch BF16", us: false, s2k: "5.92 s", s4k: "16.8 s" },
  { card: "RTX 4090", pipeline: "Stella original", us: true, s2k: "2.79 s", s4k: "7.79 s", x2k: "2.12×", x4k: "2.15×" },
  { card: "RTX 4090", pipeline: "Stella fast", us: true, s2k: "0.999 s", s4k: "4.29 s", x2k: "5.93×", x4k: "3.90×" },
];

export const IMAGESR2_PRESETS =
  "original keeps the stock weights with no quantization and the official tiling. fast quantizes for the card (NVFP4 on the 5090, FP8 on the 4090, INT8 on the 3090) and also runs on 8 GB cards, with its tiles capped to what fits (1408² on an 8 GB RTX 3070 or 4060).";

export const IMAGESR2_METHOD =
  "Wall time from an RGB image in memory to the finished image, median of 5 warm runs, on Linux. Baseline: the official Kandinsky ImageSR 2.0 PyTorch BF16 pipeline (eager), run on the same card in the same session, measured 2026-12-06 on rented cards (RTX 5090 at 575 W, RTX 4090 at 410 W).";

// ---------- vs ComfyUI (each engine's README: same card, same session) ----------

const r = (card: string, stella: string, base: string, result: string, baseNote?: string): HeadToHead => {
  const [ss, sm] = stella.split(" / ");
  const [bs, bm] = base.split(" / ");
  const [word, ratio] = result.split(" ");
  return { card, stella: { s: ss!, mem: sm! }, base: { s: bs!, mem: bm! }, result: { win: word === "Win", ratio: ratio! }, baseNote };
};

export const KREA2: HeadToHeadTable = {
  unit: "Seconds per image, 1024², 8 steps",
  mem: "GiB",
  rows: [
    r("RTX 5090 · fp8", "3.36 / 17.90", "3.85 / 19.16", "Win 1.15×"),
    r("RTX 4090 · fp8", "4.34 / 17.83", "5.79 / 18.89", "Win 1.33×"),
    r("RTX 3090 · int8 vs fp8", "10.15 / 17.94", "16.61 / 18.92", "Win 1.64×"),
    r("RTX 5070 12 GB · fp8", "9.59 / 11.39", "12.33 / 11.94", "Win 1.28×"),
    r("RTX 3060 12 GB · int8 vs fp8", "25.62 / 11.52", "41.48 / 11.85", "Win 1.62×"),
    r("RTX 5060 Ti 8 GB · fp8", "13.47 / 7.20", "17.96 / 7.94", "Win 1.33×"),
    r("RTX 3070 8 GB (270 W) · int8 vs fp8", "18.65 / 7.51", "29.00 / 7.97", "Win 1.55×"),
  ],
  note: "Baseline: ComfyUI v0.47.0's default fp8 graph, engine d2c2f8c. Full quality (unquantized weights): Stella 3.50 s (5090), 5.31 s (4090), 10.70 s (3090) in that session. ComfyUI's faster int8_convrot isn't in this table: in a later 5090 session at 600 W it beat Stella's full-quality preset (2.455 vs 3.329 s); against it, Stella's int8 took 2.760 vs 3.081 s at 400 W, using 22.78 vs 19.51 GiB. mxfp8 (RTX 50): 2.500 s at 17.83 GiB vs ComfyUI fp8_scaled 3.549 s at 19.16 GiB on a 600 W 5090.",
};

export const ACESTEP: HeadToHeadTable = {
  unit: "Seconds per song",
  mem: "GiB",
  rows: [
    r("RTX 5090 · 60 s song · full", "0.342 / 11.972", "1.174 / 16.731", "Win 3.43×"),
    r("RTX 5090 · 180 s song · full", "1.043 / 12.192", "2.168 / 26.483", "Win 2.08×"),
    r("RTX 5090 · 60 s song · fp8", "0.302 / 8.569", "1.249 / 12.044", "Win 4.14×"),
    r("RTX 5090 · 180 s song · fp8", "0.872 / 8.782", "2.214 / 21.796", "Win 2.54×"),
  ],
  note: "int8 is the fastest preset: 0.274 s per 60 s song on the 5090. It also runs on 8 GB cards: RTX 4060 Ti 1.434 s at 6.15 GiB on Linux, RTX 4060 1.93 s at 6.12 GiB on Windows. No ComfyUI run on those cards.",
};

export const H3_VIDEO: HeadToHeadTable = {
  title: "H3 video",
  unit: "Seconds per 5 s clip, 480p, 50 steps",
  mem: "GiB",
  rows: [
    r("RTX 5090 · full", "216.5 / 28.5", "275.5 / 29.1", "Win 1.27×"),
    r("RTX 5090 · fp8", "148.4 / 30.1", "225.1 / 27.4", "Win 1.52×"),
    r("RTX 4090 · full", "365.8 / 22.7", "409.0 / 21.1", "Win 1.12×"),
    r("RTX 4090 · fp8", "213.5 / 22.1", "310.0 / 22.3", "Win 1.45×"),
    r("RTX 5090 · Pika-H3-Flex 1344×768, 6 steps · full", "155.1 / 29.4", "173.4 / 22.7", "Win 1.12×", "Pika's official Diffusers recipe"),
  ],
  note: "The 4090 fp8 row's ComfyUI run was on another 4090 host. The Pika-H3-Flex row is against Pika's official Diffusers recipe, not ComfyUI, and isn't in the ComfyUI count. Needs about 88–99 GiB of system RAM (61.9 GiB peak process RSS in low-RAM mode). int8 is faster still: 131.7 s (5090), 180.8 s (4090).",
};

export const H3_IMAGE: HeadToHeadTable = {
  title: "H3 Image",
  unit: "Seconds per image, new prompt, 1024² on the 2048² canvas, 6 steps",
  mem: "GiB",
  rows: [
    r("RTX 5090 · int8", "4.753 / 27.71", "3.869 / 31.84", "Loss 1.23×"),
    r("RTX 4090 · int8", "6.840 / 23.60", "8.454 / 23.96", "Win 1.24×"),
  ],
  note: "Stella's int8 stays closer to the full-quality image (LPIPS 0.0776 vs ComfyUI's 0.1374 on the 5090) and uses 17–21 GiB less system RAM. Full quality: Stella 7.354 s (5090), 13.092 s (4090); ComfyUI's repack has no full-precision text encoder, so it doesn't run the model at official precision out of the box.",
};

export const MING: HeadToHeadTable = {
  unit: "Seconds per image, 1024², 12 steps",
  mem: "MiB",
  rows: [
    r("RTX 5090 · full vs BF16", "2.48 / 31,754", "4.19 / 31,958", "Win 1.69×"),
    r("RTX 4090 · full vs BF16", "3.57 / 23,156", "8.09 / 24,074", "Win 2.27×"),
    r("RTX 3090 · full vs BF16", "7.04 / 23,191", "14.02 / 24,115", "Win 1.99×"),
    r("RTX 5090 · int8", "1.51 / 17,686", "2.10 / 27,754", "Win 1.39×"),
    r("RTX 4060 Ti 16 GB · int8", "7.20 / 15,091", "9.91 / 15,995", "Win 1.38×"),
    r("RTX 3060 12 GB · int8", "11.58 / 11,009", "16.43 / 11,895", "Win 1.42×"),
  ],
  note: "ComfyUI's closest setups: “BF16” keeps its DiT in BF16 with an int8 text encoder; int8 rows use its faster int8 option on each card. Stella's images are closer to the official output (LPIPS 0.104 full and 0.120 int8 on the 5090, vs 0.173 and 0.236).",
};

export const COMFY_TABLES = [KREA2, ACESTEP, H3_VIDEO, H3_IMAGE, MING];

/** stella-moss-image: its README's round-5 end-to-end runs give ranges, so it is a note rather than a head-to-head row. */
export const MOSS_NOTE =
  "RTX 5090, 1024², 50 steps, text encoding included, same session: Stella int8 9.67–9.74 s per image vs 11.40–11.55 s for ComfyUI running Comfy-Org's INT8 repack; full quality (lossless) 24.41 s. On an RTX 4090: int8 13.34–13.38 s vs ComfyUI 17.55 s. A noise option draws the same starting noise on Linux and Windows, so a seed gives the same image on both.";

/** Counts only rows whose baseline is ComfyUI (rows with a baseNote use another baseline). */
export function tally(tables: HeadToHeadTable[]) {
  let wins = 0;
  let losses = 0;
  let other = 0;
  for (const t of tables) {
    for (const row of t.rows) {
      if (row.baseNote) other++;
      else if (row.result.win) wins++;
      else losses++;
    }
  }
  return { wins, losses, total: wins + losses, other };
}

export const COMFY_METHOD =
  "Baseline: ComfyUI running Comfy-Org's repack of the same model, on the same card in the same session (one H3 row on a second host of the same card, noted), a new prompt each run, text encoding included. Each row compares the same quality level (full with full, compressed with compressed); “int8 vs fp8” rows set Stella's int8 against ComfyUI's fp8. Memory is peak GPU memory.";

// ---------- stella-qwen4 (round-2 proof, December 2026) ----------

export const QWEN4_FACTS = "Linux, Windows and macOS (Metal) · a CLI plus a shared library, under 1.5 MB per platform; no CUDA toolkit or Python at inference time";

export const QWEN4_HOLDS = [
  { value: "203.4", unit: "ms", label: "4K prompt prefill · RTX 5090 at 575 W", detail: "prefill, not time to first token · 20,032 prompt tok/s" },
  { value: "38–62", unit: "tok/s", label: "5.5 GB of VRAM + 13.7 GB/s NVMe", detail: "on a 32 GB RTX 5090 capped to 5.5 GB; 4K prompt: first token in 1.86 s" },
  { value: "6.0–7.9", unit: "tok/s", label: "8 GB mode, tested on a 24 GB MacBook Air M4", detail: "4K prompt: first token in 29.6 s" },
  { value: "15–25", unit: "tok/s", label: "MacBook Air M4, 24 GB", detail: "4K prompt: first token in 27.3 s" },
] as const;

export type Qwen4Result = "win" | "tie" | "loss";

export const QWEN4_5090: { area: string; us: string; them: string; result: Qwen4Result; status: string }[] = [
  { area: "Decode, no draft, short prompt", us: "317.6 tok/s at 400 W", them: "Basalt 312–313 at 400 W", result: "win", status: "Win" },
  { area: "Decode, no draft, 7.7K / 64K context", us: "306.6 / 296.3 tok/s", them: "NInfer 338.8 / 330", result: "loss", status: "Behind ~10%" },
  { area: "Drafting, 126K context / prose", us: "633 / 399 tok/s", them: "Basalt 608 / 385", result: "win", status: "Win" },
  { area: "Drafting, structured output", us: "1,056 tok/s", them: "Basalt 1,060", result: "tie", status: "Tie" },
  { area: "Drafting, conversation / copy-edit", us: "462 / 830 tok/s", them: "Basalt 469 / NInfer 860", result: "loss", status: "Behind 1.5–3.5%" },
  { area: "Drafting, Basalt's short / coding / long output", us: "479 / 467 / 868 tok/s", them: "Basalt 498 / 524 / 928", result: "loss", status: "Behind 4–11%" },
  { area: "Drafting, NInfer's JSONL 8K / needle 7.7K", us: "1,021 / 432 tok/s", them: "NInfer 1,289 / 568", result: "loss", status: "Behind 21–24%" },
  { area: "First token, 5.9K prompt", us: "~0.31 s", them: "Basalt 379 ms", result: "win", status: "Win 1.2×" },
  { area: "Prefill, 7.7K prompt", us: "370 ms · 20,753 tok/s", them: "NInfer 0.17 s · 45,728 tok/s", result: "loss", status: "Behind 2.2×" },
  { area: "Prefill, 32K prompt", us: "1.742 s · 18,849 tok/s", them: "Basalt 31,173 tok/s", result: "loss", status: "Behind 1.65×" },
  { area: "Prefill, 64.5K prompt", us: "3.516 s", them: "NInfer 1.64 s", result: "loss", status: "Behind 2.15×" },
];

export const QWEN4_EXACT =
  "Drafting (DFlash2, MTP2 or the automatic choice between them) is exact: the same tokens as no draft at the same seed.";

export const QWEN4_METHOD =
  "Measured in December 2026 on rented RTX 5090s (400–575 W) and a 24 GB MacBook Air M4 that had other work running. Competitor numbers are theirs, as published on their own machines; we ran none of their code. Low VRAM: bare-metal Linux RTX 5090, a cold process each run reading experts with O_DIRECT from a 13.7 GB/s NVMe; no rival publishes a measured number for this tier. On the same Mac, LookAtMyQuant's MLX runtime ran at 3.53–3.77 tok/s with a 106.2 s 4K first token. Physical 8 GB Macs and low-VRAM cards have not been tested. Quality per bit is unresolved: our 3.455-bit lut3_gptq pack, dequantized to BF16 and served in vLLM, recovers 97.7% on AIME25 and GPQA-Diamond only, where GSQ-RCO publishes 99.2% for its 3.25-bit IQ3_XXS. That score is not for the q4_g32 pack in the speed table, and wasn't run through this engine.";

// ---------- Markdown (/engines.md) ----------

function mdTable(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

function h2hMarkdown(t: HeadToHeadTable): string {
  const rows = t.rows.map((row) => [
    row.card,
    `${row.stella.s} s / ${row.stella.mem} ${t.mem}`,
    `${row.base.s} s / ${row.base.mem} ${t.mem}${row.baseNote ? ` (${row.baseNote})` : ""}`,
    `${row.result.ratio} ${row.result.win ? "faster" : "slower"}`,
  ]);
  return [`${t.title ? `**${t.title}.** ` : ""}${t.unit}.`, "", mdTable(["Card · precision", "Stella", "ComfyUI", "Stella is"], rows), "", t.note].join("\n");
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

## Against the official pipeline

### stella-imagesr2

Upscaler for Kandinsky ImageSR 2.0, with the stock weights. One multi-GPU binary per OS (RTX 3090, 4090, 5090 and H100); Windows runtime verified on the 5090 only.

${linksMarkdown("imagesr2")} (Comfy Registry: \`${IMAGESR2_REGISTRY}\`)

${mdTable(
  ["Card", "Pipeline", "2048² image", "4096² image"],
  IMAGESR2_ROWS.map((row) => [
    row.card,
    row.pipeline,
    row.x2k ? `${row.s2k} (${row.x2k})` : row.s2k,
    row.x4k ? `${row.s4k} (${row.x4k})` : row.s4k,
  ]),
)}

${IMAGESR2_PRESETS} ${IMAGESR2_METHOD}

## Against ComfyUI

Stella is faster in ${t.wins} and slower in ${t.losses} of the ${t.total} same-card head-to-heads against ComfyUI below${t.other ? `, plus ${t.other} against another named baseline` : ""}. ${COMFY_METHOD}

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

${MOSS_NOTE}

## Against the fastest published LLM engines

### stella-qwen4

Language model engine for Qwen4-35B-A3B. ${QWEN4_FACTS}.

${linksMarkdown("qwen4")}

${QWEN4_HOLDS.map((h) => `- ${h.label}: ${h.value} ${h.unit} (${h.detail})`).join("\n")}

On an RTX 5090:

${mdTable(["", "Stella", "Best published", ""], QWEN4_5090.map((row) => [row.area, row.us, row.them, row.status]))}

${QWEN4_EXACT} ${QWEN4_METHOD}

Get Stella, the AI assistant for your computer: ${abs("/download")}
`;
}