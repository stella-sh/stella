import type {
  BrowserWorkerBackend,
  BrowserWorkerCall,
  BrowserWorkerChainOptions,
  BrowserWorkerChainStep,
  BrowserWorkerDownload,
} from "../worker-api.js";
import {
  WORKER_BOUND_BACKEND_PARAM,
  type BrowserSessionAction,
} from "../protocol.js";
import { isPlainObject } from "./validation.js";

/** In the user's own browser Chrome saves downloads itself. */
export const USER_BROWSER_DOWNLOADS =
  "In the user's own browser, Chrome saves the file itself: to the user's Downloads folder, or the one they chose. It may ask them where, or hold the file back. Click as usual, then look there for the new file; a name ending in .crdownload isn't finished. If after about ten seconds there is no new file, not even a .crdownload, or only a temporary one (.com.google.Chrome.… or .org.chromium.Chromium.…, on Windows a long name ending in .tmp), Chrome is probably asking the user where to save it: that temporary file isn't the download, so don't open, copy or rename it; tell them Chrome is waiting for their answer and stop, don't click again; once they have saved it, look there again. If Chrome holds it back, it isn't downloaded: say that Chrome is holding it back and that the user decides, leave it, and don't release it for them. In both cases, don't get the same file another way (curl, fetch, a script in the page).";

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const normalizeError = (value: unknown): Error => {
  if (value instanceof Error) return value;
  if (isPlainObject(value)) {
    const message =
      typeof value.error === "string"
        ? value.error
        : typeof value.message === "string"
          ? value.message
          : "Browser command failed.";
    return new Error(message);
  }
  return new Error(String(value ?? "Browser command failed."));
};

export const isLegacyTabGeneration = (generation: string): boolean =>
  generation.startsWith("legacy:");

export const tabGenerationParams = (
  generation: string,
): Readonly<{ tabGeneration?: string }> =>
  isLegacyTabGeneration(generation) ? {} : { tabGeneration: generation };

const unwrapResponse = (value: unknown): unknown => {
  let envelope = value;
  if (
    isPlainObject(envelope) &&
    isPlainObject(envelope.result) &&
    typeof envelope.result.success === "boolean"
  ) {
    envelope = envelope.result;
  } else if (
    isPlainObject(envelope) &&
    isPlainObject(envelope.response) &&
    typeof envelope.response.success === "boolean"
  ) {
    envelope = envelope.response;
  }
  if (isPlainObject(envelope) && envelope.success === false) {
    throw normalizeError(envelope);
  }
  if (
    isPlainObject(envelope) &&
    typeof envelope.success === "boolean" &&
    Object.prototype.hasOwnProperty.call(envelope, "data")
  ) {
    return envelope.data;
  }
  return envelope;
};

export const field = (value: unknown, key: string): unknown =>
  isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, key)
    ? value[key]
    : undefined;

export const fieldOrSelf = (value: unknown, key: string): unknown =>
  isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, key)
    ? value[key]
    : value;

export const stringField = (
  value: unknown,
  key: string,
  fallback = "",
): string => {
  const candidate = field(value, key);
  return typeof candidate === "string" ? candidate : fallback;
};

export const booleanField = (
  value: unknown,
  key: string,
  fallback = false,
): boolean => {
  const candidate = field(value, key);
  if (typeof candidate === "boolean") return candidate;
  if (candidate === "true") return true;
  if (candidate === "false") return false;
  return fallback;
};

export const numberField = (
  value: unknown,
  key: string,
  fallback = 0,
): number => {
  const candidate = field(value, key);
  const number =
    typeof candidate === "number"
      ? candidate
      : typeof candidate === "string" && candidate.trim() !== ""
        ? Number(candidate)
        : Number.NaN;
  return Number.isFinite(number) ? number : fallback;
};

export const chainStepData = (value: unknown, index: number): unknown => {
  const results = field(value, "results");
  if (!Array.isArray(results) || results.length <= index) return value;
  const step = results[index];
  if (isPlainObject(step) && step.success === false) throw normalizeError(step);
  if (
    isPlainObject(step) &&
    Object.prototype.hasOwnProperty.call(step, "data")
  ) {
    return step.data;
  }
  return fieldOrSelf(step, "result");
};

export const publicApiNames = <Api>(
  names: { readonly [Name in keyof Api & string]: true },
): readonly (keyof Api & string)[] =>
  Object.freeze(Object.keys(names) as (keyof Api & string)[]);

export const exposePublicApi = (
  instance: object,
  names: readonly string[],
): void => {
  const prototype = Object.getPrototypeOf(instance) as object | null;
  if (!prototype) return;
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (!descriptor) continue;
    Object.defineProperty(instance, name, {
      ...descriptor,
      enumerable: true,
    });
  }
};

export type BrowserWorkerContext = ReturnType<
  typeof createBrowserWorkerContext
>;

export const createBrowserWorkerContext = (callBrowser: BrowserWorkerCall) => {
  let selectedBackend: BrowserWorkerBackend = "in-app";
  let backendResolved = false;
  let resolvingBackend: Promise<BrowserWorkerBackend> | undefined;
  const ensureBackend = async (): Promise<BrowserWorkerBackend> => {
    if (backendResolved) return selectedBackend;
    resolvingBackend ??= callBrowser("use", ["default"]).then(
      (result) => {
        const backend = isPlainObject(result) ? result.backend : undefined;
        if (!backendResolved) {
          if (backend === "in-app" || backend === "external") {
            selectedBackend = backend;
          }
          backendResolved = true;
        }
        return selectedBackend;
      },
      (error: unknown) => {
        resolvingBackend = undefined;
        throw error;
      },
    );
    return await resolvingBackend;
  };
  const currentTabGeneration = new Map<string, string>();
  const generationKey = (
    backend: BrowserWorkerBackend,
    tabId: number,
  ): string => `${backend}:${tabId}`;
  const assertCurrentTabGeneration = (
    tabId: number,
    generation: string,
    backend: BrowserWorkerBackend = selectedBackend,
  ): void => {
    const current = currentTabGeneration.get(generationKey(backend, tabId));
    if (current !== undefined && current !== generation) {
      throw new Error(
        `Stale browser tab handle ${tabId} generation ${generation}; the numeric tab id now refers to generation ${current}. Call browser.tabs.list() and use the current handle.`,
      );
    }
  };
  const stampTabGeneration = (
    params: Record<string, unknown>,
    backend: BrowserWorkerBackend = selectedBackend,
  ): Record<string, unknown> => {
    const tabId = params.tabId;
    if (
      params.tabGeneration !== undefined ||
      !Number.isSafeInteger(tabId) ||
      (tabId as number) <= 0
    ) {
      return params;
    }
    const generation = currentTabGeneration.get(
      generationKey(backend, tabId as number),
    );
    if (generation === undefined || isLegacyTabGeneration(generation)) {
      return params;
    }
    return { ...params, tabGeneration: generation };
  };
  const command = async (
    action: BrowserSessionAction,
    params: Record<string, unknown>,
    backend?: BrowserWorkerBackend,
  ): Promise<unknown> =>
    unwrapResponse(
      await callBrowser("command", [
        action,
        {
          ...stampTabGeneration(params, backend),
          ...(backend ? { [WORKER_BOUND_BACKEND_PARAM]: backend } : {}),
        },
      ]),
    );
  const sendChain = async (
    steps: readonly BrowserWorkerChainStep[],
    chainOptions: BrowserWorkerChainOptions,
    backend?: BrowserWorkerBackend,
  ): Promise<unknown> =>
    unwrapResponse(
      await callBrowser("chain", [
        steps,
        {
          ...chainOptions,
          ...(backend ? { [WORKER_BOUND_BACKEND_PARAM]: backend } : {}),
        },
      ]),
    );
  const downloads = async (): Promise<readonly BrowserWorkerDownload[]> => {
    const value = await callBrowser("downloads", []);
    const records = Array.isArray(value) ? value.filter(isPlainObject) : [];
    return Object.freeze(
      records.map((download) => {
        const text = (key: string) =>
          typeof download[key] === "string" ? (download[key] as string) : "";
        const count = (key: string) =>
          typeof download[key] === "number" ? (download[key] as number) : 0;
        const state = text("state");
        return Object.freeze({
          id: text("id"),
          path: text("path"),
          filename: text("filename"),
          url: text("url"),
          mimeType: text("mimeType"),
          state:
            state === "completed" || state === "cancelled"
              ? state
              : "interrupted",
          receivedBytes: count("receivedBytes"),
          totalBytes: count("totalBytes"),
          startedAt: count("startedAt"),
          finishedAt: count("finishedAt"),
        });
      }),
    );
  };
  const normalizeTabGeneration = (
    value: unknown,
    tabId: number,
    name: string,
    backend: BrowserWorkerBackend = selectedBackend,
  ): string => {
    if (value === undefined || value === null) {
      return (
        currentTabGeneration.get(generationKey(backend, tabId)) ??
        `legacy:${backend}:${tabId}`
      );
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new TypeError(`${name} must be a non-empty string.`);
    }
    return value.trim();
  };
  const rememberTabGeneration = (
    backend: BrowserWorkerBackend,
    tabId: number,
    generation: string,
  ): void => {
    currentTabGeneration.set(generationKey(backend, tabId), generation);
  };

  return {
    get selectedBackend(): BrowserWorkerBackend {
      return selectedBackend;
    },
    set selectedBackend(backend: BrowserWorkerBackend) {
      selectedBackend = backend;
      backendResolved = true;
    },
    ensureBackend,
    assertCurrentTabGeneration,
    normalizeTabGeneration,
    rememberTabGeneration,
    command,
    sendChain,
    downloads,
  };
};
