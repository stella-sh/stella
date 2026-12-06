// Stella's standalone inference engines (stella.sh/engines and /engines.md).
// Every number here is copied from one of two verified sources: the public
// stella-imagesr2 README ("Verified Same-GPU Benchmarks", RTX 5090 and 4090
// rows only) and the engine-factory wave-2 scoreboard / stella-qwen4 proof.
// Don't add a number that isn't in those, and don't round them.

export const ENGINES_PATH = "/engines";
export const GOMODEL_URL = "https://gomodel.ai";

export type EngineStatus = "public" | "soon";

export type EngineLink = { label: string; href: string };

export type EngineIndexRow = {
  id: string;
  name: string;
  model: string;
  kind: string;
  status: EngineStatus;
  platforms?: string;
};

/** A same-card head-to-head: Stella vs a named baseline, seconds and GB of GPU memory. */
export type HeadToHead = {
  card: string;
  stella: { s: string; gb: string };
  base: { s: string; gb: string };
  /** "faster" or "slower", with the ratio exactly as measured. */
  result: { win: boolean; ratio: string };
  /** Set when the baseline isn't ComfyUI. */
  baseNote?: string;
};

export type HeadToHeadTable = {
  title?: string;
  unit: string;
  rows: HeadToHead[];
  note: string;
};

export const ENGINE_INDEX: EngineIndexRow[] = [
  { id: "imagesr2", name: "stella-imagesr2", model: "Kandinsky ImageSR 2.0", kind: "Image upscaling", status: "public", platforms: "Linux, Windows" },
  { id: "krea2", name: "stella-krea2", model: "Krea 2 Turbo and Raw", kind: "Image generation", status: "soon", platforms: "Linux, Windows" },
  { id: "acestep", name: "stella-acestep", model: "ACE-Step 1.5 XL Turbo", kind: "Music", status: "soon", platforms: "Linux, Windows" },
  { id: "h3", name: "stella-h3", model: "MiniMax H3 and H3 Image", kind: "Video and images", status: "soon", platforms: "Linux, Windows" },
  { id: "qwen4", name: "stella-qwen4", model: "Qwen4-35B-A3B", kind: "Language model", status: "soon", platforms: "Linux, Windows, macOS" },
  { id: "ming-image", name: "stella-ming-image", model: "Ming-Image-0.2-Design", kind: "Image generation", status: "soon" },
];

export const STATUS_LABEL: Record<EngineStatus, string> = {
  public: "Public",
  soon: "Coming soon",
};

// ---------- stella-imagesr2 (public README, RTX 5090 + RTX 4090 rows) ----------

export const IMAGESR2_LINKS: EngineLink[] = [
  { label: "GitHub", href: "https://github.com/stella-sh/stella-imagesr2" },
  { label: "Hugging Face", href: "https://huggingface.co/stella-sh/stella-imagesr2" },
  { label: "ComfyUI node", href: "https://github.com/stella-sh/ComfyUI-Stella-ImageSR2" },
];

export const IMAGESR2_REGISTRY = "comfyui-stella-imagesr2";

/** RTX 5090, 2048² image: the headline bars. */
export const IMAGESR2_BARS = [
  { label: "Official PyTorch BF16", value: 4.42, display: "4.42 s", us: false },
  { label: "Stella original", value: 2.16, display: "2.16 s", us: true },
  { label: "Stella fast", value: 0.414, display: "0.414 s", us: true },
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
  { card: "RTX 5090", pipeline: "Official PyTorch BF16", us: false, s2k: "4.42 s", s4k: "12.43 s" },
  { card: "RTX 5090", pipeline: "Stella original", us: true, s2k: "2.16 s", s4k: "6.11 s", x2k: "2.05×", x4k: "2.04×" },
  { card: "RTX 5090", pipeline: "Stella fast", us: true, s2k: "0.414 s", s4k: "1.72 s", x2k: "10.67×", x4k: "7.23×" },
  { card: "RTX 4090", pipeline: "Official PyTorch BF16", us: false, s2k: "6.08 s", s4k: "17.06 s" },
  { card: "RTX 4090", pipeline: "Stella original", us: true, s2k: "2.97 s", s4k: "8.28 s", x2k: "2.05×", x4k: "2.06×" },
  { card: "RTX 4090", pipeline: "Stella fast", us: true, s2k: "1.32 s", s4k: "5.89 s", x2k: "4.61×", x4k: "2.90×" },
];

export const IMAGESR2_PRESETS =
  "original keeps the stock weights with no quantization and the official tiling. fast quantizes for the card (NVFP4 on the 5090, FP8 on the 4090).";

export const IMAGESR2_METHOD =
  "Wall time from an RGB image in memory to the finished image, median of 5 warm runs, on Linux. Baseline: the official Kandinsky ImageSR 2.0 PyTorch BF16 pipeline on the same card. Re-timed by an independent reproduction on rented cards (RTX 5090 at 500 W, RTX 4090 at 350 W).";

// ---------- Wave 2 (engine-factory scoreboard: vs ComfyUI, same card, same session) ----------

const r = (
  card: string,
  stella: string,
  base: string,
  result: string,
  baseNote?: string,
): HeadToHead => {
  const [ss, sg] = stella.split(" / ");
  const [bs, bg] = base.split(" / ");
  const [word, ratio] = result.split(" ");
  return { card, stella: { s: ss!, gb: sg! }, base: { s: bs!, gb: bg! }, result: { win: word === "Win", ratio: ratio! }, baseNote };
};

export const KREA2: HeadToHeadTable = {
  unit: "Seconds per image, 1024², 8 steps",
  rows: [
    r("RTX 5090 · fp8", "3.36 / 17.9", "3.85 / 19.2", "Win 1.15×"),
    r("RTX 4090 · fp8", "4.34 / 17.8", "5.79 / 18.9", "Win 1.33×"),
    r("RTX 3090 · int8 vs fp8", "10.15 / 17.9", "16.61 / 18.9", "Win 1.64×"),
    r("RTX 5070 12 GB · fp8", "9.59 / 11.4", "12.33 / 11.9", "Win 1.28×"),
    r("RTX 3060 12 GB · int8 vs fp8", "25.62 / 11.5", "41.48 / 11.8", "Win 1.62×"),
    r("RTX 5060 Ti 8 GB · fp8", "13.47 / 7.2", "17.96 / 7.9", "Win 1.33×"),
    r("RTX 3070 8 GB (270 W) · int8 vs fp8", "18.65 / 7.5", "29.00 / 8.0", "Win 1.55×"),
  ],
  note: "Full quality: Stella 3.50 s (5090), 5.31 s (4090), 10.70 s (3090), faster even than ComfyUI's compressed fp8. ComfyUI at full quality wasn't measured.",
};

export const ACESTEP: HeadToHeadTable = {
  unit: "Seconds per song",
  rows: [
    r("RTX 5090 · 60 s song · full", "0.34 / 12.0", "1.17 / 16.7", "Win 3.43×"),
    r("RTX 5090 · 180 s song · full", "1.04 / 12.2", "2.17 / 26.5", "Win 2.08×"),
    r("RTX 5090 · 60 s song · fp8", "0.30 / 8.6", "1.25 / 12.0", "Win 4.14×"),
    r("RTX 5090 · 180 s song · fp8", "0.87 / 8.8", "2.21 / 21.8", "Win 2.54×"),
  ],
  note: "Also runs int8 on 8 GB cards on Linux: RTX 4060 Ti 1.43 s / 6.2 GB per 60 s song. No ComfyUI run on those cards.",
};

export const H3_VIDEO: HeadToHeadTable = {
  title: "H3 video",
  unit: "Seconds per 5 s clip, 480p, 50 steps",
  rows: [
    r("RTX 5090 · full", "216.5 / 28.5", "275.5 / 29.1", "Win 1.27×"),
    r("RTX 5090 · fp8", "148.4 / 30.1", "225.1 / 27.4", "Win 1.52×"),
    r("RTX 4090 · full", "365.8 / 22.7", "409.0 / 21.1", "Win 1.12×"),
    r("RTX 4090 · fp8", "213.5 / 22.1", "310.0 / 22.3", "Win 1.45×"),
    r("RTX 5090 · Pika-H3-Flex 1344×768, 6 steps · full", "155.1 / 29.4", "173.4 / 22.7", "Win 1.12×", "Pika's official Diffusers recipe"),
  ],
  note: "Needs 88–99 GB of system RAM (62 GB in low-RAM mode). int8 is faster still: 131.7 s (5090), 180.8 s (4090).",
};

export const H3_IMAGE: HeadToHeadTable = {
  title: "H3 Image",
  unit: "Seconds per image, 2048², 6 steps",
  rows: [
    r("RTX 5090 · int8", "4.75 / 27.7", "3.82 / 31.8", "Loss 1.24×"),
    r("RTX 4090 · int8", "6.86 / 23.6", "8.26 / 24.0", "Win 1.20×"),
  ],
  note: "Stella's int8 stays closer to the full-quality image (LPIPS 0.078 vs ComfyUI's 0.137). Full quality: Stella 7.35 s (5090), 13.72 s (4090); ComfyUI at full quality wasn't measured.",
};

export const WAVE2_TABLES = [KREA2, ACESTEP, H3_VIDEO, H3_IMAGE];

export function tally(tables: HeadToHeadTable[]) {
  let wins = 0;
  let losses = 0;
  for (const t of tables) for (const row of t.rows) row.result.win ? wins++ : losses++;
  return { wins, losses, total: wins + losses };
}

export const WAVE2_METHOD =
  "Baseline: ComfyUI running Comfy-Org's official repack of the same model, on the same card in the same session, a new prompt each run, text encoding included. Each row compares the same quality level (full with full, compressed with compressed); “int8 vs fp8” rows set Stella's int8 against ComfyUI's fp8. GB is GPU memory.";

// ---------- stella-qwen4 (launch-readiness proof) ----------

export const QWEN4_HOLDS = [
  { value: "<1.5", unit: "MB", label: "One binary", detail: "no CUDA toolkit, no Python" },
  { value: "24.7–30.4", unit: "tok/s", label: "Apple M4, 24 GB", detail: "at 15 GiB" },
  { value: "17–27", unit: "tok/s", label: "4–6 GB of VRAM + NVMe", detail: "at 5.5 GB" },
] as const;

export const QWEN4_5090 = [
  { area: "Decode, no draft", us: "269–281 tok/s", them: "NInfer 339 · Basalt 312", status: "Behind 10–17%" },
  { area: "Decode, drafting", us: "365–458 tok/s (exact MTP)", them: "NInfer 568–1,289 · Basalt up to 1,060 (DFlash2)", status: "Behind 1.3–2.8×" },
  { area: "Prefill", us: "~1,930 tok/s · 4K prompt in 2.1 s", them: "NInfer ~45,700 tok/s", status: "Behind ~24×" },
] as const;

export const QWEN4_METHOD =
  "Measured in December 2026 on rented RTX 5090s and an Apple M4. Competitor numbers are theirs, as published. On the M4, LookAtMyQuant's real code ran at 0.8–3.8 tok/s or ran out of memory; for the 4–6 GB tier no rival has a measured number.";

// ---------- Markdown (/engines.md) ----------

function mdTable(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

function h2hMarkdown(t: HeadToHeadTable): string {
  const rows = t.rows.map((row) => [
    row.card,
    `${row.stella.s} s / ${row.stella.gb} GB`,
    `${row.base.s} s / ${row.base.gb} GB${row.baseNote ? ` (${row.baseNote})` : ""}`,
    `${row.result.ratio} ${row.result.win ? "faster" : "slower"}`,
  ]);
  return [`${t.title ? `**${t.title}.** ` : ""}${t.unit}.`, "", mdTable(["Card · precision", "Stella", "ComfyUI", "Stella is"], rows), "", t.note].join("\n");
}

export function renderEnginesMarkdown(abs: (path: string) => string): string {
  const t = tally(WAVE2_TABLES);
  return `# Stella engines

> Markdown version of ${abs(ENGINES_PATH)} for agents and LLMs.
> Standalone C++/CUDA inference engines for open models, built by the Stella team (FROMYOU, LLC). Each one is measured against a named baseline.

${mdTable(
  ["Engine", "Model", "Does", "Status", "Runs on"],
  ENGINE_INDEX.map((e) => [e.name, e.model, e.kind, STATUS_LABEL[e.status], e.platforms ?? ""]),
)}

Every measured run, Stella's and everyone else's: ${GOMODEL_URL}

## stella-imagesr2 (public)

Upscaler for Kandinsky ImageSR 2.0, with the stock weights. Linux and Windows; RTX 3090, 4090, 5090 and H100 from one binary.

- Code: ${IMAGESR2_LINKS[0]!.href}
- Weights: ${IMAGESR2_LINKS[1]!.href}
- ComfyUI node: ${IMAGESR2_LINKS[2]!.href} (Comfy Registry: \`${IMAGESR2_REGISTRY}\`)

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

## Coming soon (private preview)

${t.wins} faster and ${t.losses} slower across the ${t.total} same-card head-to-heads below. ${WAVE2_METHOD}

### stella-krea2

Image generation for Krea 2 Turbo and Krea 2 Raw. Linux and Windows.

${h2hMarkdown(KREA2)}

### stella-acestep

Music generation for ACE-Step 1.5 XL Turbo. Linux and Windows.

${h2hMarkdown(ACESTEP)}

### stella-h3

Video and image generation for MiniMax H3 and H3 Image. Linux and Windows.

${h2hMarkdown(H3_VIDEO)}

${h2hMarkdown(H3_IMAGE)}

### stella-qwen4

Language model engine for Qwen4-35B-A3B. One binary under 1.5 MB, no CUDA toolkit or Python; Linux, Windows and macOS (Metal).

${QWEN4_HOLDS.map((h) => `- ${h.label}: ${h.value} ${h.unit} (${h.detail})`).join("\n")}

On an RTX 5090:

${mdTable(["", "Stella", "Best published", ""], QWEN4_5090.map((row) => [row.area, row.us, row.them, row.status]))}

${QWEN4_METHOD}

### stella-ming-image

Text-to-image for Ming-Image-0.2-Design. No public numbers yet.

Get Stella, the AI assistant for your computer: ${abs("/download")}
`;
}