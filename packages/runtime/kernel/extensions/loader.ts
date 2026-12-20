import { promises as fs } from "fs";
import path from "path";
import { pathToFileURL } from "url";
import * as Effect from "effect/Effect";
import type {
  ToolDefinition,
  HookDefinition,
  ProviderDefinition,
  PromptTemplate,
  LoadedExtensions,
  ExtensionFactory,
  ExtensionRegistrationApi,
} from "./types.js";
import type { ExtensionServices } from "./services.js";
import { extractFrontmatter } from "../frontmatter.js";
import { runExtensionEffect, tryExtensionOp } from "./effect-runtime.js";

const log = (...args: unknown[]) =>
  console.error("[stella:extensions]", ...args);
type LoadError = (what: string, message: string) => void;

/**
 * Node's ESM loader caches modules by their full specifier and exposes no API
 * to evict one, so a query that changes per load (mtime plus a per-load token)
 * makes an edited file import fresh, leaking the old module record. Bun's
 * registry can be evicted: `evictExtensionModules` drops every module under
 * the extensions folder before a load, so an extension's own helper files load
 * fresh too, not just its entry file.
 */
const cacheBusterEffect = (
  filePath: string,
  loadToken: string,
): Effect.Effect<string> =>
  tryExtensionOp(() => fs.stat(filePath)).pipe(
    Effect.map((stat) => stat.mtimeMs),
    Effect.catch(() => Effect.succeed(0)),
    Effect.map((mtime) => `?v=${mtime}-${loadToken}`),
  );

const readDirOrEmpty = (dir: string): Effect.Effect<string[]> =>
  tryExtensionOp(() => fs.readdir(dir)).pipe(
    Effect.catch(() => Effect.succeed([] as string[])),
  );

const importModules = <T>(
  dir: string,
  suffix: string,
  loadToken: string,
  logError: LoadError,
): Effect.Effect<T[]> =>
  Effect.gen(function* () {
    const results: T[] = [];
    const entries = yield* readDirOrEmpty(dir);

    for (const entry of entries) {
      if (!entry.endsWith(suffix)) continue;
      const filePath = path.join(dir, entry);
      yield* Effect.gen(function* () {
        const resolvedPath = path.resolve(filePath);
        const fileUrl =
          pathToFileURL(resolvedPath).href +
          (yield* cacheBusterEffect(filePath, loadToken));
        const mod = yield* tryExtensionOp(
          () => import(/* @vite-ignore */ fileUrl),
        );
        const definition = mod.default ?? mod;
        if (definition && typeof definition === "object") {
          results.push(definition as T);
          log(`Loaded ${suffix}: ${entry}`);
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            logError(`Failed to load ${filePath}:`, (error as Error).message);
          }),
        ),
      );
    }

    return results;
  });

const readDirDirentsOrEmpty = (dir: string) =>
  tryExtensionOp(() => fs.readdir(dir, { withFileTypes: true })).pipe(
    Effect.catch(() => Effect.succeed([] as import("fs").Dirent[])),
  );

const promptTemplateCache = new Map<
  string,
  { sig: string; template: PromptTemplate }
>();
const MAX_PROMPT_TEMPLATE_CACHE = 128;

const loadExtensionFactories = (
  baseDir: string,
  loadToken: string,
  services: ExtensionServices,
  logError: LoadError,
): Effect.Effect<LoadedExtensions> =>
  Effect.gen(function* () {
    const collected: LoadedExtensions = {
      tools: [],
      hooks: [],
      providers: [],
      prompts: [],
      agents: [],
    };

    const entries = yield* readDirDirentsOrEmpty(baseDir);
    const candidateDirs = entries.filter(
      (entry) =>
        !entry.name.startsWith(".") &&
        (entry.isDirectory() || entry.isSymbolicLink()),
    );

    const resolvedEntries = yield* Effect.all(
      candidateDirs.map((entry) =>
        Effect.gen(function* () {
          const extensionDir = path.join(baseDir, entry.name);
          if (entry.isSymbolicLink()) {
            const stat = yield* tryExtensionOp(() => fs.stat(extensionDir)).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            if (!stat?.isDirectory()) return null;
          }
          for (const fileName of ["index.js", "index.ts"]) {
            const candidate = path.join(extensionDir, fileName);
            const accessible = yield* tryExtensionOp(() =>
              fs.access(candidate),
            ).pipe(
              Effect.map(() => true),
              Effect.catch(() => Effect.succeed(false)),
            );
            if (accessible) {
              return { name: entry.name, entryFilePath: candidate };
            }
          }
          return null;
        }),
      ),
      { concurrency: "unbounded" },
    );

    for (const item of resolvedEntries) {
      if (!item) continue;
      const { name: entry, entryFilePath } = item;
      yield* Effect.gen(function* () {
        const resolvedPath = path.resolve(entryFilePath);
        const fileUrl =
          pathToFileURL(resolvedPath).href +
          (yield* cacheBusterEffect(entryFilePath, loadToken));
        const mod = yield* tryExtensionOp(
          () => import(/* @vite-ignore */ fileUrl),
        );
        const factory = (mod.default ?? mod) as ExtensionFactory;
        if (typeof factory !== "function") {
          return;
        }

        const api: ExtensionRegistrationApi = {
          on(event, handler, filter) {
            collected.hooks.push({
              event,
              filter,
              handler,
            });
          },
          registerTool(tool) {
            collected.tools.push(tool);
          },
          registerProvider(provider) {
            collected.providers.push(provider);
          },
          registerPrompt(prompt) {
            collected.prompts.push(prompt);
          },
          registerAgent(agent) {
            collected.agents.push(agent);
          },
        };

        yield* tryExtensionOp(async () => factory(api, services));
        log(`Loaded extension: ${entry}`);
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            logError(
              `Failed to load extension ${entryFilePath}:`,
              (error as Error).message,
            );
          }),
        ),
      );
    }

    return collected;
  });

const loadPrompts = (dir: string, logError: LoadError): Effect.Effect<PromptTemplate[]> =>
  Effect.gen(function* () {
    const entries = (yield* readDirOrEmpty(dir)).filter((entry) =>
      entry.endsWith(".prompt.md"),
    );

    const loaded = yield* Effect.all(
      entries.map((entry) => {
        const filePath = path.join(dir, entry);
        return tryExtensionOp(async (): Promise<PromptTemplate | null> => {
          const stat = await fs.stat(filePath, { bigint: true });
          const sig = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
          const cached = promptTemplateCache.get(filePath);
          if (cached && cached.sig === sig) {
            return cached.template;
          }
          const raw = await fs.readFile(filePath, "utf-8");
          const { metadata, body } = extractFrontmatter(raw);
          const baseName = entry.replace(/\.prompt\.md$/, "");
          const template: PromptTemplate = {
            name: typeof metadata.name === "string" ? metadata.name : baseName,
            description:
              typeof metadata.description === "string"
                ? metadata.description
                : "",
            template: body.trim() || raw,
            filePath,
          };
          promptTemplateCache.delete(filePath);
          promptTemplateCache.set(filePath, { sig, template });
          while (promptTemplateCache.size > MAX_PROMPT_TEMPLATE_CACHE) {
            const oldest = promptTemplateCache.keys().next().value;
            if (oldest === undefined) break;
            promptTemplateCache.delete(oldest);
          }
          log(`Loaded prompt: ${entry}`);
          return template;
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              promptTemplateCache.delete(filePath);
              logError(
                `Failed to load prompt ${filePath}:`,
                (error as Error).message,
              );
              return null;
            }),
          ),
        );
      }),
      { concurrency: "unbounded" },
    );

    return loaded.filter((item): item is PromptTemplate => item !== null);
  });

const evictExtensionModules = (baseDir: string): void => {
  if (typeof Bun === "undefined") return;
  const root = path.resolve(baseDir) + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root)) delete require.cache[key];
  }
};

let loadExtensionsCallCount = 0;
const LOADER_RELOAD_WARN_THRESHOLD = 50;

export function loadExtensions(
  baseDir: string,
  services: ExtensionServices,
  onError?: (detail: string) => void,
): Promise<LoadedExtensions> {
  const logError: LoadError = (what, message) => {
    log(what, message);
    onError?.(what + " " + message);
  };
  return runExtensionEffect(
    Effect.gen(function* () {
      loadExtensionsCallCount += 1;
      if (loadExtensionsCallCount === LOADER_RELOAD_WARN_THRESHOLD) {
        log(
          `Extensions have been (re)loaded ${loadExtensionsCallCount} times this session. ` +
            "Each reload leaks the previous version's module records into the Node ESM loader cache. " +
            "If you're seeing memory pressure, restart Stella to clear the cache.",
        );
      }
      log(`Loading extensions from ${baseDir}`);
      evictExtensionModules(baseDir);

      const loadToken = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const [tools, hooks, providers, prompts, registered] = yield* Effect.all(
        [
          importModules<ToolDefinition>(
            path.join(baseDir, "tools"),
            ".tool.ts",
            loadToken,
            logError,
          ),
          importModules<HookDefinition>(
            path.join(baseDir, "hooks"),
            ".hook.ts",
            loadToken,
            logError,
          ),
          importModules<ProviderDefinition>(
            path.join(baseDir, "providers"),
            ".provider.ts",
            loadToken,
            logError,
          ),
          loadPrompts(path.join(baseDir, "prompts"), logError),
          loadExtensionFactories(baseDir, loadToken, services, logError),
        ],
        { concurrency: "unbounded" },
      );

      const loaded: LoadedExtensions = {
        tools: [...tools, ...registered.tools],
        hooks: [...hooks, ...registered.hooks],
        providers: [...providers, ...registered.providers],
        prompts: [...prompts, ...registered.prompts],
        agents: [...registered.agents],
      };

      log(
        `Loaded ${loaded.tools.length} tools, ${loaded.hooks.length} hooks, ${loaded.providers.length} providers, ${loaded.prompts.length} prompts, ${loaded.agents.length} agents`,
      );

      return loaded;
    }),
  );
}
