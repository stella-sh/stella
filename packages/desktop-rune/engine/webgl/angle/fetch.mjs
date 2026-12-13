#!/usr/bin/env node
// Build-time only. Extract the standalone ANGLE binaries, never a browser.
// Usage: node fetch.mjs [output-directory] [darwin-arm64|darwin-x64|linux-arm64|linux-x64|win32-arm64|win32-x64]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

// Official release SHASUMS256.txt, plus hashes of the exact members for cache hits.
// Chromium 151+ stopped shipping standalone libraries. Pin both members per target.
const version = '43.9.2';
const builds = {
  'win32-x64': {
    archive: 'fbb58f5b5d0d013079875225d875444ae0909d90218f7a394b3a4bb40e2ade2b',
    'libEGL.dll': 'de95682f63eb8c329de264e8dd0bf5e3e8f94a32472fd0a499b278a51f0469e1',
    'libGLESv2.dll': 'e9dfb6c955f823bfb9b0b9b9cef792ba1c64b14ef83b4d5a7215bdb626a5bcc1',
    'LICENSES.chromium.html': 'afd14e736e8e95a41eb86cee1db2c44e96c73c15e344dcab63fbec8d970e782a',
  },
  'win32-arm64': {
    archive: '168c7c2e9d472f78c5dc18b5a2a1aec48b64e5235002ca2f5697f5e3493fe1c5',
    'libEGL.dll': '37ad4535e18870c4b51531b78ef22398ce37bef0de68650c976321bd3d24835c',
    'libGLESv2.dll': 'af0ac2b250bcbabff8b7fc29086fe7017a73f673ed10299ee12589fca2c48ca5',
    'LICENSES.chromium.html': 'afd14e736e8e95a41eb86cee1db2c44e96c73c15e344dcab63fbec8d970e782a',
  },
  'linux-x64': {
    archive: 'a5a09c7016fae5f4882d622cabc9360f5aa5198bd49fce820c4a68ddccb7501c',
    'libEGL.so': 'f04d36e03fe2e8341e2b11201d107d62e35e42419ba71b49480f0dbbae82553e',
    'libGLESv2.so': 'efc92fef34d6d3beee01409881841e5e88c8e47ca89d4e53ddeb79ba3772db40',
    'libvulkan.so.1': 'cd4e79eeabce13641a87b166b3ee644c29091e8f022666786caaae4d6ddc0db3',
  },
  'linux-arm64': {
    archive: '8ca87f5ea898ad2b25e88da21204b14edd1c5202aee5ba09ac308522bd30b9aa',
    'libEGL.so': 'd724705203d396bd61ef69aeff5a2c358df7995bb15447448e7108aef6cbec89',
    'libGLESv2.so': '7b782c6c438c6231894ec52719c310f0fb9b4a4a87a917c50ccbfacb5d1b9c02',
    'libvulkan.so.1': '1589c2aea93facd50edb98ce344305ea74367bf6af7f775644205e7ffdc2aa87',
  },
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
const cache = join(process.env.STELLA_ANGLE_CACHE || join(homedir(), '.cache', 'stella-angle'), platform);
const destination = resolve(process.argv[2] ?? cache);
const notices = 'LICENSES.chromium.html';
const hashes = { [notices]: '8adbe85f5043ba1ea2d6a97c04a38b3c45fb4263daba3da259b708737bb73dca', ...libraries };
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
    const windows = process.platform === 'win32';
    const system = (name) => join(process.env.SystemRoot, 'System32', name);
    execFileSync(windows ? system('curl.exe') : '/usr/bin/curl', ['-q', '-fsSL', '--retry', '3', '--proto', '=https', '-o', zip, url]);
    if (sha(readFileSync(zip)) !== archive) throw new Error(`ANGLE archive SHA-256 mismatch: ${url}`);
    const prefix = !platform.startsWith('darwin-') ? '' : 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/';
    return readMembers((name) => {
      const member = name === notices ? name : prefix + name;
      return execFileSync(windows ? system('tar.exe') : '/usr/bin/unzip',
        [windows ? '-xOf' : '-p', zip, member], { maxBuffer: 24 << 20 });
    });
  });
  install(cache, files);
  return files;
}
const files = provision();
if (destination !== cache) install(destination, files);
console.log(destination);
