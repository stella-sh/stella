import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_CODE_PACKAGES } from "./sandbox-code.mjs";

const workerRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const repoRoot = path.resolve(workerRoot, "..", "..");
const sourceLockPath = path.join(workerRoot, "sandbox-image.bun.lock");

let imageRoot = path.join(workerRoot, ".image");
let refreshLock = false;
let customOutput = false;
let generatedRefreshRoot = false;
for (const argument of process.argv.slice(2)) {
  if (argument === "--refresh-lock") {
    refreshLock = true;
  } else if (argument.startsWith("--output=")) {
    const output = argument.slice("--output=".length).trim();
    if (!output) {
      throw new Error("--output requires a directory.");
    }
    imageRoot = path.resolve(output);
    customOutput = true;
  } else {
    throw new Error(`Unknown image preparation argument: ${argument}`);
  }
}

// Bun 1.4 discovers parent workspaces before creating a missing nested lock.
if (refreshLock && !customOutput) {
  imageRoot = await mkdtemp(path.join(tmpdir(), "stella-image-lock-refresh-"));
  customOutput = true;
  generatedRefreshRoot = true;
}

if (customOutput && !generatedRefreshRoot) {
  const outputExists = await stat(imageRoot)
    .then(() => true)
    .catch((error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    });
  if (outputExists) {
    throw new Error("--output must name a new directory.");
  }
} else {
  await rm(imageRoot, { recursive: true, force: true });
}
await mkdir(path.join(imageRoot, "packages"), { recursive: true });

const OFFICE_PACKAGE = "stella-office";

const officeRoot = path.join(repoRoot, "packages", OFFICE_PACKAGE);

const isExcluded = (source) => {
  const segments = path.relative(officeRoot, source).split(path.sep);
  const name = segments.at(-1) ?? "";
  return (
    segments.includes("node_modules") ||
    segments.includes(".git") ||
    segments.includes("tests") ||
    segments[0] === "vendor" ||
    name.startsWith("stella-office-") ||
    name === ".stella-office.json"
  );
};

const rootPackage = JSON.parse(
  await readFile(path.join(repoRoot, "package.json"), "utf8"),
);
const workerPackage = JSON.parse(
  await readFile(path.join(workerRoot, "package.json"), "utf8"),
);
const dockerfile = await readFile(path.join(workerRoot, "Dockerfile"), "utf8");
const sandboxPackageVersion =
  workerPackage.dependencies?.["@cloudflare/sandbox"];
const imageBunVersion = workerPackage.devDependencies?.bun;
const imageBunPath = path.join(
  workerRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "bun.exe" : "bun",
);
const bunRuntimeMatch = dockerfile.match(
  /^FROM\s+docker\.io\/oven\/bun:([^\s-]+)-debian@sha256:[0-9a-f]+\s+AS\s+bun-runtime\s*$/m,
);
const bunRuntimeVersion = bunRuntimeMatch?.[1];
// The SDK's helper binary is copied from the cloudflare/sandbox image whose
// tag matches the installed package; a mismatched shim breaks `Files`.
const sandboxToolsMatch = dockerfile.match(
  /^FROM\s+docker\.io\/cloudflare\/sandbox:([^\s@]+)@sha256:[0-9a-f]+\s+AS\s+sandbox-tools\s*$/m,
);
const sandboxToolsVersion = sandboxToolsMatch?.[1];
if (
  typeof sandboxPackageVersion !== "string" ||
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(sandboxPackageVersion)
) {
  throw new Error(
    "Cloud image @cloudflare/sandbox dependency must use an exact version.",
  );
}
if (sandboxToolsVersion !== sandboxPackageVersion) {
  throw new Error(
    `Cloud image Sandbox SDK ${sandboxPackageVersion} does not match sandbox-tools image ${sandboxToolsVersion ?? "<missing>"}.`,
  );
}
if (
  typeof imageBunVersion !== "string" ||
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(imageBunVersion)
) {
  throw new Error("Cloud image Bun build tool must use an exact version.");
}
if (bunRuntimeVersion !== imageBunVersion) {
  throw new Error(
    `Cloud image Bun build tool ${imageBunVersion} does not match Docker runtime ${bunRuntimeVersion ?? "<missing>"}.`,
  );
}
const EXECUTOR_ENTRY = path.join(repoRoot, "packages/executor-cloud/src/cli.ts");
const tracedImports = async (declared) => {
  const esbuild = createRequire(path.join(workerRoot, "package.json"))("esbuild");
  // Bun lists some npm packages (undici, ws) as built-ins and Node does not.
  // A name a manifest declares is always a package, so either runtime traces
  // the same set.
  const builtins = new Set(
    builtinModules.filter((name) => !declared.has(name)),
  );
  const nameOf = (specifier) =>
    specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : specifier.split("/")[0];
  const names = new Set();
  await esbuild.build({
    entryPoints: [EXECUTOR_ENTRY],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    plugins: [
      {
        name: "image-dependencies",
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, ({ path: specifier }) => {
            if (specifier.startsWith("@stella/")) return undefined;
            const name = nameOf(specifier);
            const builtin =
              specifier.startsWith("node:") ||
              specifier.startsWith("bun:") ||
              specifier === "bun" ||
              builtins.has(name);
            if (!builtin) names.add(name);
            return { path: specifier, external: true };
          });
        },
      },
    ],
  });
  return [...names].sort();
};
const workspaceDependencies = new Set();
const workspaceVersions = new Map();
for (const packageName of SANDBOX_CODE_PACKAGES) {
  const manifest = JSON.parse(
    await readFile(
      path.join(repoRoot, "packages", packageName, "package.json"),
      "utf8",
    ),
  );
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    workspaceDependencies.add(name);
    if (!version.startsWith("workspace:")) workspaceVersions.set(name, version);
  }
}
const executorDependencies = {};
for (const name of await tracedImports(
  new Set([
    ...workspaceDependencies,
    ...Object.keys(rootPackage.dependencies ?? {}),
  ]),
)) {
  const version =
    rootPackage.dependencies?.[name] ?? workspaceVersions.get(name);
  if (typeof version !== "string") {
    throw new Error(
      `The cloud executor imports ${name}, but no code bundle workspace or the root manifest declares it.`,
    );
  }
  executorDependencies[name] = version;
}

// The official Claude Code every cloud turn runs (packages/executor-cloud/src/claude-cli.ts). Bump it with each
// release (`bun run image:lock:refresh` after), so containers never install one at runtime.
const CLAUDE_CODE_VERSION = "2.1.336";

const imagePackage = {
  name: "stella-cloud-executor-image",
  private: true,
  type: "module",
  dependencies: {
    ...executorDependencies,
    "@anthropic-ai/claude-code": CLAUDE_CODE_VERSION,
  },
};

await writeFile(
  path.join(imageRoot, "package.json"),
  `${JSON.stringify(imagePackage, null, 2)}\n`,
);

await cp(officeRoot, path.join(imageRoot, "packages", OFFICE_PACKAGE), {
  recursive: true,
  filter: (source) => !isExcluded(source),
});
await cp(path.join(workerRoot, "sandbox-bin"), path.join(imageRoot, "bin"), {
  recursive: true,
});

const runBunLockCommand = ({ frozen }) => {
  const result = spawnSync(
    imageBunPath,
    [
      "install",
      "--lockfile-only",
      "--ignore-scripts",
      "--save-text-lockfile",
      ...(frozen ? ["--frozen-lockfile"] : []),
    ],
    {
      cwd: imageRoot,
      encoding: "utf8",
      stdio: "pipe",
    },
  );
  if (result.status !== 0) {
    throw new Error(
      [
        frozen
          ? "The checked-in Sandbox image lock no longer matches the staged manifests. Run `bun run image:lock:refresh` and review the dependency diff."
          : "Unable to refresh the Sandbox image lock.",
        result.stdout,
        result.stderr,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
};

const stagedLockPath = path.join(imageRoot, "bun.lock");
if (refreshLock) {
  // Bun 1.4 does not emit a new lockfile when --production and --lockfile-only
  // are combined.
  await cp(sourceLockPath, stagedLockPath);
  runBunLockCommand({ frozen: false });
  await cp(stagedLockPath, sourceLockPath);
} else {
  await cp(sourceLockPath, stagedLockPath);
  runBunLockCommand({ frozen: true });
}

const lockBytes = await readFile(stagedLockPath);
const lockSha256 = createHash("sha256").update(lockBytes).digest("hex");
await writeFile(
  path.join(imageRoot, "image-build.json"),
  `${JSON.stringify(
    {
      schemaVersion: 1,
      sandboxSdkVersion: sandboxPackageVersion,
      sandboxToolsImage: `docker.io/cloudflare/sandbox:${sandboxToolsVersion}`,
      dependencyLockSha256: `sha256:${lockSha256}`,
    },
    null,
    2,
  )}\n`,
);

if (generatedRefreshRoot) {
  await rm(imageRoot, { recursive: true, force: true });
} else {
  const inputs = createHash("sha256").update(dockerfile);
  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : 1));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      const info = await stat(absolute);
      inputs.update(
        `\0${path.relative(imageRoot, absolute)}\0${info.mode & 0o777}\0`,
      );
      inputs.update(await readFile(absolute));
    }
  };
  await walk(imageRoot);
  process.stdout.write(
    `${JSON.stringify({
      event: "sandbox_image_inputs",
      sha256: inputs.digest("hex"),
      dependencyLockSha256: `sha256:${lockSha256}`,
    })}\n`,
  );
}
