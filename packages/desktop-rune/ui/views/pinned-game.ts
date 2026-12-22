import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runeGamePage, safeJson } from "@stella/views/html-view";
import { viewLiveKey } from "@stella/views/paths";

/** What a pinned game's `stella.storage` can hold, as JSON text (the engine's `saves::MAX_SAVE`). */
const MAX_SAVE = 1024 * 1024;
const MAX_ASSETS = 2048;

/** Where one App's pinned game keeps its saves: by the App, so a new version of the game still finds them. */
export const gameSaveFile = (filePath: string): string =>
  join(
    process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"),
    "game-saves",
    `${new Bun.CryptoHasher("sha256").update(viewLiveKey(filePath)).digest("hex").slice(0, 32)}.json`,
  );

const readSave = (file: string): string => {
  try {
    return statSync(file).size <= MAX_SAVE ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};

const SAVE_MESSAGE = "stella:game-save:";
/** Keep a save the WebView player sent; false for any other message. */
export const keepGameSave = (file: string, message: string): boolean => {
  if (!message.startsWith(SAVE_MESSAGE)) return false;
  const json = message.slice(SAVE_MESSAGE.length);
  if (Buffer.byteLength(json) > MAX_SAVE) return true;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, json);
  renameSync(`${file}.tmp`, file);
  return true;
};

type Asset = { url: string } | { type: string; bytes: Uint8Array };

/** A pinned file's leading assets and its script, as the engine splits them (htmlpage/src/assets.rs). */
function split(file: Uint8Array): { assets: Asset[]; script: string } {
  const text = new TextDecoder("utf-8", { fatal: true });
  const assets: Asset[] = [];
  let at = 0;
  while (new TextDecoder().decode(file.subarray(at, at + 14)) === "// @rune/asset") {
    const end = file.indexOf(10, at);
    const [, raw, value] = /^\/\/ @rune\/asset(-bytes)? (.*?)\r?$/u.exec(end < 0 ? "" : text.decode(file.subarray(at, end))) ?? [];
    if (!value || assets.length >= MAX_ASSETS) throw new Error("Invalid Rune game asset.");
    at = end + 1;
    if (!raw) {
      if (!value.startsWith("data:")) throw new Error("Invalid Rune game asset.");
      assets.push({ url: value });
      continue;
    }
    const [type, size] = value.split(" ");
    const next = at + Number(size);
    if (!type || !/^\d+$/u.test(size ?? "") || file[next] !== 10) throw new Error("Invalid Rune game asset.");
    assets.push({ type, bytes: file.subarray(at, next) });
    at = next + 1;
  }
  return { assets, script: text.decode(file.subarray(at)) };
}

// The page side: raw assets ride the document as base64 blocks and become Blobs; saves go out as one message.
const PLAYER = String.raw`
function pinnedExtras(list, saved) {
  const assets = list.map((entry, n) => {
    if (typeof entry === "string") return entry;
    const block = document.getElementById("asset-" + n);
    const blob = new Blob([Uint8Array.from(atob(block.textContent), (c) => c.charCodeAt(0))], { type: entry[0] });
    block.remove();
    const size = blob.size;
    return Object.freeze({
      type: entry[0], size, url: URL.createObjectURL(blob),
      async bytes(offset = 0, length = size - offset) {
        if (!(offset >= 0 && length >= 0 && offset + length <= size)) throw new RangeError("Outside the asset");
        return blob.slice(Math.trunc(offset), Math.trunc(offset) + Math.trunc(length)).arrayBuffer();
      },
    });
  });
  const save = (json) => {
    if (new Blob([json]).size > ${MAX_SAVE}) throw new DOMException("a game can keep 1 MB", "QuotaExceededError");
    window.__stellaBridge.post("${SAVE_MESSAGE}" + json);
  };
  return { assets, stella: { storage: gameStorage(saved, save) } };
}
// As in the native player (htmlpage/src/game.js).
function gameStorage(saved, save) {
  let kept = new Map();
  try {
    for (const [key, value] of Object.entries(JSON.parse(saved || '{}'))) kept.set(key, JSON.stringify(value));
  } catch { /* not a save file: start empty */ }
  // The whole store goes out on each change. A store that is too big throws here, before anything changes.
  const keep = next => {
    save('{' + [...next].map(([key, json]) => JSON.stringify(key) + ':' + json).join(',') + '}');
    kept = next;
  };
  return Object.freeze({
    get: key => kept.has(String(key)) ? JSON.parse(kept.get(String(key))) : undefined,
    async set(key, value) {
      const json = JSON.stringify(value), next = new Map(kept);
      if (json === undefined) next.delete(String(key)); else next.set(String(key), json);
      keep(next);
    },
    async remove(key) { const next = new Map(kept); next.delete(String(key)); keep(next); },
    async clear() { keep(new Map()); },
  });
}`;

/** A pinned game for the sandboxed WebView player: the same bytes the native one gets, as one offline document. */
export function pinnedGameDocument(file: Uint8Array, saveFile: string): Uint8Array {
  const { assets, script } = split(file);
  const list = assets.map((asset) => ("url" in asset ? asset.url : [asset.type]));
  const blocks = assets.map((asset, n) =>
    "url" in asset ? "" : `<script type="application/octet-stream" id="asset-${n}">${Buffer.from(asset.bytes).toString("base64")}</script>`,
  );
  return new TextEncoder().encode(
    runeGamePage(script, `${blocks.join("")}<script>${PLAYER}</script>`, `pinnedExtras(${safeJson(list)}, ${safeJson(readSave(saveFile))})`),
  );
}
