#!/usr/bin/env node

import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { isEntryPoint } from "../../../scripts/lib/entry-point.mjs";

const workerRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const repoRoot = path.resolve(workerRoot, "..", "..");

export const SANDBOX_CODE_PACKAGES = Object.freeze([
  "contracts",
  "runtime",
  "executor-cloud",
  "model-catalog",
  "agent",
  "node-shared",
  "mcp-server",
  "views",
]);

export const sandboxCodeAssetsDirectory = path.join(
  workerRoot,
  ".wrangler",
  "sandbox-code",
);
export const SANDBOX_CODE_ASSET_PREFIX = "sandbox-code";

const EXECUTOR_ENTRYPOINTS = [
  "packages/executor-cloud/src/cli.ts",
  "packages/executor-cloud/src/claude-keeper.ts",
  "packages/executor-cloud/src/code-keeper.ts",
  "packages/executor-cloud/src/claude-post-tool-use-hook.ts",
  "packages/executor-cloud/src/world-tree-cli.ts",
  "packages/runtime/kernel/tools/identity-file-write-cli.ts",
];

// Native, binary, optional, or large cold-path packages stay external and resolve
// from `/opt/stella/node_modules` (symlinked by `stella-code-install`).
const SANDBOX_EXTERNAL = [
  "node:*",
  ...builtinModules,
  "@anthropic-ai/claude-code",
  "@silvia-odwyer/photon-node",
  "sucrase",
  "typescript",
  "undici",
  "yaml",
];

const encoder = new TextEncoder();

const header = ({ name, mode, size, type, linkname = "" }) => {
  const block = new Uint8Array(512);
  let prefix = "";
  let base = name;
  if (encoder.encode(name).length > 100) {
    const split = name.lastIndexOf("/", 155);
    prefix = name.slice(0, split);
    base = name.slice(split + 1);
    if (
      split <= 0 ||
      encoder.encode(prefix).length > 155 ||
      encoder.encode(base).length > 100
    ) {
      throw new Error(`Path is too long for the sandbox code archive: ${name}`);
    }
  }
  const put = (offset, length, value) => {
    const bytes = encoder.encode(value);
    if (bytes.length > length) throw new Error(`Tar field overflow: ${value}`);
    block.set(bytes, offset);
  };
  const octal = (offset, length, value) =>
    put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  put(0, 100, base);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  block.fill(0x20, 148, 156);
  put(156, 1, type);
  put(157, 100, linkname);
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  put(265, 32, "root");
  put(297, 32, "root");
  put(345, 155, prefix);
  let checksum = 0;
  for (const byte of block) checksum += byte;
  put(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return block;
};

const tar = (entries) => {
  const chunks = [];
  for (const entry of entries) {
    if (entry.kind === "directory") {
      chunks.push(
        header({ name: `${entry.path}/`, mode: 0o755, size: 0, type: "5" }),
      );
    } else if (entry.kind === "symlink") {
      chunks.push(
        header({
          name: entry.path,
          mode: 0o777,
          size: 0,
          type: "2",
          linkname: entry.target,
        }),
      );
    } else {
      chunks.push(
        header({
          name: entry.path,
          mode: entry.executable ? 0o755 : 0o644,
          size: entry.bytes.length,
          type: "0",
        }),
        entry.bytes,
      );
      const padding = (512 - (entry.bytes.length % 512)) % 512;
      if (padding) chunks.push(new Uint8Array(padding));
    }
  }
  chunks.push(new Uint8Array(1024));
  return Buffer.concat(chunks);
};

const lazySucrasePlugin = {
  name: "lazy-sucrase",
  setup(buildApi) {
    buildApi.onLoad(
      { filter: /packages[/\\]views[/\\]src[/\\]sucrase-loader\.ts$/ },
      () => ({
        contents:
          'import { createRequire } from "node:module";\nlet _fn;\nexport const loadSucraseTransform = () => (_fn ??= createRequire(import.meta.url)("sucrase").transform);\n',
        loader: "js",
      }),
    );
  },
};

// TypeScript stays external, but the view type checker's ES5 lib (packages/views/src/kit-texts.js) is
// a text import of one of its files: left external, the sandbox's runtime loads that .d.ts as a module
// ("Missing 'default' export"), so every cloud task's `view` call failed. Inline it as text.
const typescriptLibTextPlugin = {
  name: "typescript-lib-text",
  setup(buildApi) {
    const require = createRequire(path.join(repoRoot, "packages/views/package.json"));
    buildApi.onResolve({ filter: /^typescript\/lib\/[\w.]+\.d\.ts$/ }, (args) => ({
      path: require.resolve(args.path),
      namespace: "typescript-lib-text",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "typescript-lib-text" }, async (args) => ({
      contents: await readFile(args.path, "utf8"),
      loader: "text",
    }));
  },
};

export const buildSandboxCode = async ({
  assetsDirectory = sandboxCodeAssetsDirectory,
} = {}) => {
  const virtualOutdir = path.join(repoRoot, "packages/executor-cloud/src");
  const bundled = await build({
    absWorkingDir: repoRoot,
    entryPoints: EXECUTOR_ENTRYPOINTS,
    outdir: virtualOutdir,
    outExtension: { ".js": ".ts" },
    entryNames: "[name]",
    chunkNames: "[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    loader: { ".md": "text", ".txt": "text" },
    conditions: ["bun", "node", "import"],
    external: SANDBOX_EXTERNAL,
    // Whitespace and syntax only: the code kernel runs functions' own source (`Function.prototype.toString`) in its
    // worker, and that source calls keepNames' `__name` helper by name, which a renamed identifier would break.
    minifyWhitespace: true,
    minifySyntax: true,
    keepNames: true,
    sourcemap: false,
    write: false,
    logLevel: "warning",
    plugins: [lazySucrasePlugin, typescriptLibTextPlugin],
  });

  const entries = [
    { kind: "directory", path: "node_modules" },
    { kind: "directory", path: "packages" },
    { kind: "directory", path: "packages/executor-cloud" },
    { kind: "directory", path: "packages/executor-cloud/src" },
    {
      kind: "file",
      path: "package.json",
      executable: false,
      bytes: Buffer.from(
        `${JSON.stringify(
          { name: "stella-sandbox-code", private: true, type: "module" },
          null,
          2,
        )}\n`,
      ),
    },
    {
      kind: "symlink",
      path: "packages/stella-office",
      target: "/opt/stella/packages/stella-office",
    },
  ];

  for (const output of bundled.outputFiles) {
    const relative = path
      .relative(repoRoot, output.path)
      .replaceAll(path.sep, "/");
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Sandbox code bundle escaped repo root: ${relative}`);
    }
    entries.push({
      kind: "file",
      path: relative,
      executable: false,
      bytes: Buffer.from(output.contents),
    });
  }

  entries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const archive = gzipSync(tar(entries), { level: 9 });
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const directory = path.join(assetsDirectory, SANDBOX_CODE_ASSET_PREFIX);
  await rm(assetsDirectory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${sha256}.tar.gz`);
  await writeFile(file, archive);
  return {
    sha256,
    bytes: archive.length,
    files: entries.filter((entry) => entry.kind === "file").length,
    sourceBytes: entries.reduce(
      (sum, entry) => sum + (entry.kind === "file" ? entry.bytes.length : 0),
      0,
    ),
    file,
  };
};

if (isEntryPoint(import.meta.url)) {
  const bundle = await buildSandboxCode();
  process.stdout.write(
    `${JSON.stringify({
      event: "sandbox_code_bundle",
      sha256: bundle.sha256,
      bytes: bundle.bytes,
      files: bundle.files,
      sourceBytes: bundle.sourceBytes,
      file: path.relative(workerRoot, bundle.file),
    })}\n`,
  );
}
