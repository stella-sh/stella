// Runs Darkline, Anomaly's PDF command line tool, downloading the pinned release the first time it's needed.
//
//   node pdf.mjs <darkline arguments>
//
// To move to a newer release, change VERSION and the checksums (the release's SHA256SUMS) together,
// and check the commands SKILL.md and pdf.md name.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { download, fail, place, removeOtherVersions, run, toolFolder } from "./fetch-tool.mjs";

const VERSION = "1.5.0";
const FILES = "https://anoma.ly/release/darkline/files";
const RELEASE = `https://github.com/anomalyco/darkline/releases/download/v${VERSION}`;
const BUILDS = {
  "darwin-arm64": ["darwin-arm64.tar.gz", "cc6353adadcbabd0fc229a937e7cfe30f22c69f590147731941d584cb6f8b042"],
  "darwin-x64": ["darwin-x64.tar.gz", "b8b77af2360434e126f02a75b3a39d3e00e512533d0e9e85653e769945187a5f"],
  "linux-arm64": ["linux-arm64-musl.tar.gz", "55ac23cd434accd27cfbbb78e44f45a87eecf9ab10c6d737fa08b640c1b42153"],
  "linux-x64": ["linux-x64-musl.tar.gz", "e850afdeb7844b5201788b4306b17840805d6cfb62180facb69d0a877cc4c667"],
  "win32-arm64": ["windows-arm64.exe", "9b9931a555f09fa3d1d99f49dc2fe6b3c1d374b646080f7dd3e38621b84d7b9d"],
  "win32-x64": ["windows-x64.exe", "522a7ed09eb2c0d08e5fd605e05d346981d183eb4b27c6ec700fca3230293576"],
};
// Macs and Windows read scans with the system's own recogniser; Linux needs these models.
const OCR_MODELS = [
  ["PP-OCRv6_small_det", "onnx", "d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e"],
  ["PP-OCRv6_small_det", "yml", "193f435274bf9f0b5f71a929bbfbcf148282df7e633b34e7c373e8f44741b516"],
  ["PP-OCRv6_small_rec", "onnx", "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634"],
  ["PP-OCRv6_small_rec", "yml", "ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1"],
];

const fileFromTar = (tar, name) => {
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const entry = tar.toString("utf8", at, at + 100).split("\0")[0];
    const size = parseInt(tar.toString("latin1", at + 124, at + 136), 8);
    if (path.posix.basename(entry) === name && size > 0) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${name} is missing from the download`);
};

const ensureDarkline = async (root) => {
  const windows = process.platform === "win32";
  const binary = path.join(root, VERSION, windows ? "darkline.exe" : "darkline");
  if (existsSync(binary)) return binary;
  const build = BUILDS[`${process.platform}-${process.arch}`];
  if (!build) throw new Error(`no build for ${process.platform} ${process.arch}`);
  const [suffix, sha256] = build;
  const name = `darkline-${VERSION}-${suffix}`;
  console.error(`Downloading Darkline ${VERSION} (once)...`);
  const bytes = await download([`${RELEASE}/${name}`, `${FILES}/${sha256}/${name}`], sha256);
  place(binary, windows ? bytes : fileFromTar(gunzipSync(bytes), "darkline"), 0o755);
  removeOtherVersions(root, VERSION);
  return binary;
};

const ensureOcrModels = async (root) => {
  const models = path.join(root, "ocr-models");
  const missing = OCR_MODELS.filter(([model, type]) => !existsSync(path.join(models, model, `inference.${type}`)));
  if (missing.length > 0) console.error("Downloading the text recognition models (31 MB, once)...");
  await Promise.all(
    missing.map(async ([model, type, sha256]) =>
      place(path.join(models, model, `inference.${type}`), await download([`${FILES}/${sha256}/${model}.${type}`], sha256)),
    ),
  );
  return models;
};

const commandAt = (args) => args.findIndex((arg, at) => !arg.startsWith("-") && args[at - 1] !== "--threads");

const wantsOcr = (args) => {
  if (args.includes("--help") || args.includes("-h")) return false;
  const option = args.findIndex((arg) => arg === "--ocr" || arg.startsWith("--ocr="));
  const value = option < 0 ? "off" : args[option].slice("--ocr=".length) || args[option + 1];
  return args[commandAt(args)] === "ocr" || value !== "off";
};

// Windows PowerShell's UTF-8 files start with a byte-order mark, which would silently become part of a password.
const refuseByteOrderMarks = (args) => {
  for (const [at, arg] of args.entries()) {
    const [, flag, inline] = arg.match(/^(--(?:user-|owner-)?password-file|--json-values)(?:=(.*))?$/su) ?? [];
    const file = flag && (inline ?? args[at + 1]);
    if (file && existsSync(file) && readFileSync(file).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
      throw new Error(`${file} starts with a byte-order mark; save it as UTF-8 without one`);
    }
  }
};

try {
  const args = process.argv.slice(2);
  refuseByteOrderMarks(args);
  const root = toolFolder("darkline");
  const binary = await ensureDarkline(root);
  const env = { ...process.env };
  if (wantsOcr(args)) {
    // Otherwise Darkline keeps the text it recognised, private scans included, in a cache folder of its own.
    if (!args.includes("--no-cache")) args.splice(commandAt(args) + 1, 0, "--no-cache");
    if (process.platform === "linux" && !env.READER_OCR_MODELS) env.READER_OCR_MODELS = await ensureOcrModels(root);
  }
  run("pdf", binary, args, env);
} catch (error) {
  fail("pdf", error);
}
