import {
  ACESTEP,
  COMFY_METHOD,
  ENGINE_INDEX,
  ENGINE_LINK_LABELS,
  H3_IMAGE,
  H3_VIDEO,
  IMAGESR2_METHOD,
  IMAGESR2_PIPELINES,
  IMAGESR2_PRESETS,
  KREA2,
  MING,
  MOSS_NOTE,
  QWEN4_5090,
  QWEN4_EXACT,
  QWEN4_FACTS,
  QWEN4_HOLDS,
  QWEN4_METHOD,
  QWEN4_STATUS,
  type HeadToHeadTable,
} from "../../../lib/engines";

// The benchmark copy is projected from lib/engines.ts (also the source of
// /engines.md), where every figure sits apart from its sentence as a {placeholder}.
const tableCopy = (t: HeadToHeadTable) => ({
  title: t.title ?? "",
  unit: t.unit,
  note: t.note,
  altBaseline: t.altBaseline ?? "",
});

/** /engines. */
export const engines = {
  meta: {
    title: "Stella engines: local C++/CUDA inference",
    description:
      "Seven standalone C++/CUDA engines for open models, built by the Stella team and public on GitHub. stella-imagesr2 upscales a 2048² image in {fast} vs {official} for the official PyTorch BF16 pipeline on an RTX 5090.",
  },
  finaleBody: "The AI assistant for your computer, from the team behind these engines.",
  hero: {
    title: "Stella engines",
    lede: "Standalone C++/CUDA engines for open models, built by the Stella team. Every number is measured against a named baseline.",
  },
  index: {
    label: "All engines",
    engine: "Engine",
    model: "Model",
    runsOn: "Runs on",
    code: "Code",
    onGitHub: "{name} on GitHub",
    board: "Every measured run, Stella’s and everyone else’s, is on <link>gomodel.ai</link>.",
    core: "All but stella-qwen4 build on <link>libstella</link>, our shared open-source CUDA core.",
    rows: Object.fromEntries(ENGINE_INDEX.map((row) => [row.id, { kind: row.kind, platforms: row.platforms }])),
  },
  links: {
    label: "{name} links",
    comfyRegistry: "Comfy Registry",
    kinds: { ...ENGINE_LINK_LABELS },
  },
  table: {
    cardPrecision: "Card · precision",
    stellaIs: "Stella is",
    versus: "vs {baseline}",
    faster: "faster",
    slower: "slower",
  },
  official: {
    heading: "Against the official pipeline",
    what: "Upscaler for Kandinsky ImageSR 2.0, with the stock weights.",
    facts:
      "Linux and Windows · one multi-GPU binary per OS for RTX 3090, 4090, 5090 and H100 · Windows runtime verified on the 5090",
    barsUnit: "<b>{card}</b> · seconds per {size} image",
    tableUnit: "<b>{card}</b> · seconds per image, speed-up over the official pipeline",
    pipeline: "Pipeline",
    imageSize: "{size} image",
    pipelines: { ...IMAGESR2_PIPELINES },
    presets: IMAGESR2_PRESETS,
    method: IMAGESR2_METHOD,
  },
  comfy: {
    heading: "Against ComfyUI",
    tally: "Across the {total} same-card head-to-heads against ComfyUI below, Stella is faster in {wins} and slower in {losses}.",
    tallyAll: "Stella is faster in all {total} same-card head-to-heads against ComfyUI below.",
    otherBaseline: "One more row is against another named baseline (marked).",
    method: COMFY_METHOD,
    krea2: {
      what: "Image generation for Krea 2 Turbo and Krea 2 Raw.",
      facts: "Linux and Windows · tested from 8 GB cards to the RTX 5090",
    },
    acestep: {
      what: "Music generation for ACE-Step 1.5 XL Turbo.",
      facts: "Linux and Windows",
    },
    h3: {
      what: "Video and image generation for MiniMax H3 and H3 Image.",
      facts: "Linux and Windows",
    },
    ming: {
      what: "Text-to-image for Ming-Image-0.2-Design.",
      facts: "Linux and Windows · 1:4 to 4:1 sizes · int8 runs on 12 and 16 GB cards",
    },
    moss: {
      what: "Text-to-image for MOSS-Image.",
      facts: "Linux and Windows",
      note: MOSS_NOTE,
    },
    tables: {
      krea2: tableCopy(KREA2),
      acestep: tableCopy(ACESTEP),
      h3Video: tableCopy(H3_VIDEO),
      h3Image: tableCopy(H3_IMAGE),
      ming: tableCopy(MING),
    },
  },
  llm: {
    heading: "Against the fastest published LLM engines",
    what: "Language model engine for Qwen4-35B-A3B.",
    facts: QWEN4_FACTS,
    holds: QWEN4_HOLDS.map((hold) => ({ label: hold.label, detail: hold.detail })),
    tableUnit: "<b>{card}</b> · against the best published numbers",
    measure: "Measure",
    bestPublished: "Best published",
    result: "Result",
    areas: QWEN4_5090.map((row) => row.area),
    status: { ...QWEN4_STATUS },
    exact: QWEN4_EXACT,
    method: QWEN4_METHOD,
  },
};