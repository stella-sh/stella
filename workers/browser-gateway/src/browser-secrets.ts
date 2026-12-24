import {
  BrowserSecretMaskRun,
  BrowserSecretPlaceholderError,
  BrowserSecretVault,
  protectActionData,
  rememberFilledSecret,
  siteOfUrl,
  substituteBrowserPlaceholders,
  type SavedBrowserSecrets,
} from "@stella/node-shared/browser/secret-masking.js";
import { containsBrowserSecretPlaceholder } from "@stella/node-shared/browser/secret-placeholder.js";
import {
  secureFillCheckOf,
  secureFillMatches,
  type SecureFillCheck,
} from "@stella/contracts/secure-fill";
import { GatewayError } from "./errors.js";

const MAX_VAULTS = 16;
const MAX_WATCHED_THREADS = 256;

type Params = Record<string, unknown>;

export type SecretPage = Readonly<{
  url(): Promise<string | undefined>;
}>;

const MASKED_ACTIONS: Readonly<Record<string, string>> = {
  "browser.evaluate": "evaluate",
  "browser.requests": "requests",
  "browser.response_body": "responsebody",
  "browser.cookies": "cookies_get",
};

export type SubstitutedParams = Readonly<{
  params: unknown;
  inserted?: ReadonlyMap<string, string>;
}>;

export class ThreadBrowserSecrets {
  private constructor(private readonly vault: BrowserSecretVault) {}

  static from(saved?: SavedBrowserSecrets): ThreadBrowserSecrets {
    return new ThreadBrowserSecrets(new BrowserSecretVault(saved));
  }

  save(maxChars: number): SavedBrowserSecrets {
    return this.vault.save(maxChars);
  }

  hide(values: readonly string[]): void {
    for (const value of values) rememberFilledSecret(this.vault, value);
  }

  async substitute(
    action: string,
    params: unknown,
    page: SecretPage,
  ): Promise<SubstitutedParams> {
    if (
      typeof params !== "object" ||
      params === null ||
      !action.startsWith("browser.") ||
      !containsBrowserSecretPlaceholder(JSON.stringify(params))
    ) {
      return { params };
    }
    const inserted = new Map<string, string>();
    const swap = async (name: string, given: Params): Promise<Params> => {
      const swapped = await substituteBrowserPlaceholders(
        this.vault,
        "command",
        [name, given],
        async () => siteOfUrl(await page.url()),
      );
      if (!swapped) return given;
      for (const [value, placeholder] of swapped.inserted) {
        inserted.set(value, placeholder);
      }
      return swapped.args[1] as Params;
    };
    const given = params as Params;
    let next: Params = given;
    try {
      switch (action) {
        case "browser.open": {
          const { url } = await swap("navigate", { url: given.startUrl });
          next = { ...given, startUrl: url };
          break;
        }
        case "browser.navigate":
          next = await swap("navigate", given);
          break;
        case "browser.evaluate":
          next = await swap("evaluate", given);
          break;
        case "browser.set_cookies":
          if (Array.isArray(given.cookies)) {
            const cookies: unknown[] = [];
            for (const cookie of given.cookies) {
              cookies.push(
                typeof cookie === "object" && cookie !== null
                  ? await swap("cookies_set", cookie as Params)
                  : cookie,
              );
            }
            next = { ...given, cookies };
          }
          break;
        case "browser.login_takeover":
          break;
        default:
          next = await swap(action, given);
      }
    } catch (error) {
      if (error instanceof BrowserSecretPlaceholderError) {
        throw new GatewayError(
          "secret_refused",
          409,
          error.unreplayable
            ? `${error.unreplayable} stands for a password typed from secure input, which can't be sent from a placeholder. Have the user sign in with browser.requestLoginTakeover instead.`
            : error.message,
        );
      }
      throw error;
    }
    return { params: next, inserted };
  }

  async mask(
    action: string,
    params: unknown,
    data: unknown,
    page: SecretPage,
    inserted?: ReadonlyMap<string, string>,
  ): Promise<unknown> {
    if (data === undefined || action === "browser.screenshot") return data;
    const run = new BrowserSecretMaskRun(this.vault, {
      ...(inserted ? { reverse: inserted } : {}),
      scriptResult: action === "browser.evaluate",
    });
    const masked = run.deep(protectActionData(
      run,
      MASKED_ACTIONS[action] ?? action,
      params as Params,
      data,
    ));
    if (run.hasPendingSites) {
      run.bindPendingSites(
        siteOfUrl(await page.url().catch(() => undefined)),
      );
    }
    return masked;
  }
}

const keepNewest = <T>(entries: Map<string, T>, key: string, value: T): void => {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > MAX_WATCHED_THREADS) entries.delete(entries.keys().next().value!);
};

/**
 * Tells a value typed by use_secure_value from any other typing. That tool runs a page check carrying the
 * value's hash before it types; containers started before that check came first run it right after.
 */
export class SecureFillWatch {
  private readonly checks = new Map<string, SecureFillCheck>();
  private readonly fills = new Map<string, string>();

  secureValue(threadDigest: string, action: string, params: unknown): string | undefined {
    const given = (params ?? {}) as Params;
    const filled = this.fills.get(threadDigest);
    this.fills.delete(threadDigest);
    if (action === "browser.fill" && typeof given.value === "string") {
      const check = this.checks.get(threadDigest);
      if (check && secureFillMatches(given.value, check)) return given.value;
      keepNewest(this.fills, threadDigest, given.value);
      return undefined;
    }
    const check = action === "browser.evaluate" ? secureFillCheckOf(given.script) : undefined;
    if (!check) return undefined;
    keepNewest(this.checks, threadDigest, check);
    return filled !== undefined && secureFillMatches(filled, check) ? filled : undefined;
  }

  clear(): void {
    this.checks.clear();
    this.fills.clear();
  }
}

export class ThreadSecretCache {
  private readonly threads = new Map<string, ThreadBrowserSecrets>();

  get(threadDigest: string): ThreadBrowserSecrets | undefined {
    const found = this.threads.get(threadDigest);
    if (found) this.put(threadDigest, found);
    return found;
  }

  put(threadDigest: string, secrets: ThreadBrowserSecrets): void {
    this.threads.delete(threadDigest);
    this.threads.set(threadDigest, secrets);
    while (this.threads.size > MAX_VAULTS) {
      this.threads.delete(this.threads.keys().next().value!);
    }
  }

  clear(): void {
    this.threads.clear();
  }
}
