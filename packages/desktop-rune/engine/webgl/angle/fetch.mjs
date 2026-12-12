#!/usr/bin/env node
// Build-time only. Extract the standalone ANGLE binaries, never a browser.
// Usage: node fetch.mjs [output-directory] [darwin-arm64|darwin-x64]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

// Official release SHASUMS256.txt, plus hashes of the exact members for cache hits.
// Chromium 151+ stopped shipping standalone libraries. This pair is ANGLE d894250308b2.
const version = '43.9.2';
const builds = {
  'darwin-arm64': {
    archive: 'b77db9739fff6922052219adc7a70fe892afaeb0f277a4249fd441434299a372',
    'libEGL.dylib': 'c8796f11a968f237ea379816bff6532e03fd54084f24a0e523e65784a7c9b72d',
    'libGLESv2.dylib': '6a3262447c987a66d5f01fd989848c5287a945c9bc0b6a1080cc0f2838f6a6f0',
  },
  'darwin-x64': {
    archive: '14d55f2240fef60bb4afbd5570e86ae4a1c476c15e099b0fd981384fd6047a30',
    'libEGL.dylib': 'fdc09d040113b55c1c330d77c65992fbcde7160699647a5af36c1532aed11df1',
    'libGLESv2.dylib': 'c332aa4ecb2e91191324d19c8366a1abcba3c06d79b2355e6edd63011ad75417',
  },
};
const platform = process.argv[3] ?? `${process.platform}-${process.arch}`;
if (!Object.hasOwn(builds, platform)) throw new Error(`No ANGLE build for ${platform}`);
const { archive, ...libraries } = builds[platform];
const cache = join(homedir(), '.cache', 'stella-angle', platform);
const destination = resolve(process.argv[2] ?? cache);
const notices = 'LICENSES.chromium.html';
const hashes = { ...libraries, [notices]: '8adbe85f5043ba1ea2d6a97c04a38b3c45fb4263daba3da259b708737bb73dca' };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const filename = (name) => name === notices ? `${name}.gz` : name;

// Stage privately on the same volume. Do not modify a mapped dylib in place.
function stage(dir, fn) {
  mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(dir, '.angle-'));
  try { return fn(tmp); } finally { rmSync(tmp, { recursive: true, force: true }); }
}
function install(dir, files) {
  stage(dir, (tmp) => {
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(tmp, filename(name));
      writeFileSync(path, name === notices ? gzipSync(bytes) : bytes);
      renameSync(path, join(dir, filename(name)));
    }
  });
}
function readMembers(read) {
  const result = {};
  for (const [name, hash] of Object.entries(hashes)) {
    const bytes = read(name);
    if (sha(bytes) !== hash) throw new Error(`ANGLE ${name} SHA-256 mismatch`);
    result[name] = bytes;
  }
  return result;
}
function provision() {
  try {
    return readMembers((name) => {
      const bytes = readFileSync(join(cache, filename(name)));
      return name === notices ? gunzipSync(bytes, { maxOutputLength: 24 << 20 }) : bytes;
    });
  } catch {
    // Missing, stale or corrupt cache: only a fresh verified release may replace it.
  }
  const files = stage(cache, (tmp) => {
    const url = `https://github.com/electron/electron/releases/download/v${version}/electron-v${version}-${platform}.zip`;
    const zip = join(tmp, 'release.zip');
    execFileSync('/usr/bin/curl', ['-q', '-fsSL', '--retry', '3', '--proto', '=https', '-o', zip, url]);
    if (sha(readFileSync(zip)) !== archive) throw new Error(`ANGLE archive SHA-256 mismatch: ${url}`);
    const prefix = 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/';
    return readMembers((name) => execFileSync('/usr/bin/unzip', ['-p', zip, name === notices ? name : prefix + name], { maxBuffer: 24 << 20 }));
  });
  install(cache, files);
  return files;
}
const files = provision();
if (destination !== cache) install(destination, files);
console.log(destination);
