#!/usr/bin/env node
/**
 * Builds the Firefox/Zen extension: the shared files, plus extension/firefox.
 *   node scripts/package-firefox-extension.js [output.xpi]
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(scriptDir, "../extension");
const read = (file) => JSON.parse(readFileSync(path.join(extensionDir, file), "utf8"));
const { version } = read("firefox/manifest.json");
if (version !== read("manifest.json").version) {
  throw new Error("The Firefox and Chrome manifests name different versions.");
}
const outputPath = path.resolve(
  process.argv[2] || path.join(scriptDir, `../dist/stella-browser-firefox-${version}.xpi`),
);

const stagingDir = mkdtempSync(path.join(os.tmpdir(), "stella-browser-firefox-"));
try {
  for (const entry of ["background.js", "popup.css", "popup.html", "popup.js", "commands", "lib", "icons", "firefox"]) {
    cpSync(path.join(extensionDir, entry), path.join(stagingDir, entry), {
      recursive: true,
      filter: (source) => !source.endsWith(".cjs") && !path.basename(source).startsWith("."),
    });
  }
  renameSync(path.join(stagingDir, "firefox/manifest.json"), path.join(stagingDir, "manifest.json"));
  mkdirSync(path.dirname(outputPath), { recursive: true });
  rmSync(outputPath, { force: true });
  const zipped = spawnSync("zip", ["-X", "-q", "-r", outputPath, "."], { cwd: stagingDir, encoding: "utf8" });
  if (zipped.status !== 0) throw new Error(zipped.stderr || "zip failed");
  console.log(outputPath);
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
