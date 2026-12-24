import { createHmac, randomBytes } from "node:crypto";

import {
  BROWSER_SECRET_PLACEHOLDER_PATTERN,
  BROWSER_SECRET_PLACEHOLDER_PREFIX,
  containsBrowserSecretPlaceholder,
  isBrowserSecretPlaceholder,
} from "./secret-placeholder.js";

const MAX_SECRETS_PER_SESSION = 4_096;
const MAX_SESSIONS = 64;
export const MIN_KNOWN_LENGTH = 4;
const MIN_BASE64_PIECE_LENGTH = 8;
const INDEX_KEY_LENGTH = 3;
const MAX_JSON_DEPTH = 64;
const PLACEHOLDER_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

type SecretEntry = {
  value: string;
  placeholder: string;
  sites: Set<string>;
  replayable: boolean;
  /** Set when another task typed it and it's only known here for a while. */
  until?: number;
};

type IndexedVariant = { text: string; placeholder: string };
type VariantIndex = Map<number, IndexedVariant[]>;

const indexKey = (text: string, at: number): number =>
  (text.charCodeAt(at) * 65_536 + text.charCodeAt(at + 1)) * 65_536 +
  text.charCodeAt(at + 2);

const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.nz", "org.nz", "net.nz",
  "co.jp", "ne.jp", "or.jp", "ac.jp",
  "co.kr", "or.kr",
  "co.in", "net.in", "org.in", "firm.in", "gen.in", "ind.in",
  "com.br", "net.br", "org.br",
  "com.cn", "net.cn", "org.cn",
  "com.mx", "com.ar", "com.co", "com.tr", "com.sg", "com.my", "com.ph",
  "com.hk", "com.tw", "com.vn", "com.pk", "com.ng", "com.eg", "com.sa",
  "co.za", "co.id", "co.il", "co.th", "co.ke",
  "github.io", "gitlab.io", "vercel.app", "netlify.app", "pages.dev",
  "workers.dev", "herokuapp.com", "web.app", "firebaseapp.com", "appspot.com",
  "azurewebsites.net", "cloudfront.net", "amazonaws.com", "onrender.com",
  "fly.dev", "glitch.me", "repl.co", "ngrok.io", "ngrok-free.app",
]);

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export const siteOfHost = (rawHost: string): string | undefined => {
  let host = rawHost.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  if (!host) return undefined;
  if (host.startsWith("[")) return host;
  host = host.replace(/:\d+$/, "");
  if (IPV4.test(host) || !host.includes(".")) return host;
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_LABEL_SUFFIXES.has(lastTwo)) return labels.slice(-3).join(".");
  return lastTwo;
};

export const siteOfUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const url = new URL(raw);
    if (!/^(?:https?|wss?):$/.test(url.protocol)) return undefined;
    return siteOfHost(url.hostname);
  } catch {
    return undefined;
  }
};

const isAbsoluteHttpUrl = (raw: unknown): raw is string =>
  typeof raw === "string" && /^(?:https?|wss?):\/\//i.test(raw.trim());

export type SavedBrowserSecrets = Readonly<{
  key: string;
  secrets: readonly (readonly [value: string, sites: readonly string[]])[];
}>;

export class BrowserSecretVault {
  readonly #key: Uint8Array;
  readonly #byValue = new Map<string, SecretEntry>();
  readonly #byPlaceholder = new Map<string, SecretEntry>();
  #index: VariantIndex | null = null;
  #merged:
    | {
        base: VariantIndex;
        extra: ReadonlyMap<string, string>;
        index: VariantIndex;
      }
    | undefined;

  constructor(saved?: SavedBrowserSecrets) {
    this.#key = saved
      ? Uint8Array.from(atob(saved.key), (char) => char.charCodeAt(0))
      : randomBytes(32);
    for (const [value, sites] of saved?.secrets ?? []) {
      const entry = this.remember(value, undefined, true);
      for (const site of sites) entry.sites.add(site);
    }
  }

  get size(): number {
    return this.#byValue.size;
  }

  save(maxChars: number): SavedBrowserSecrets {
    const secrets: (readonly [string, readonly string[]])[] = [];
    let room = maxChars;
    for (const entry of [...this.#byValue.values()].reverse()) {
      if (!entry.replayable) continue;
      room -= entry.value.length + [...entry.sites].join().length;
      if (room < 0) break;
      secrets.push([entry.value, [...entry.sites]]);
    }
    return {
      key: btoa(String.fromCharCode(...this.#key)),
      secrets: secrets.reverse(),
    };
  }

  remember(
    value: string,
    site: string | undefined,
    replayable: boolean,
    until?: number,
  ): SecretEntry {
    let entry = this.#byValue.get(value);
    if (entry) {
      this.#byValue.delete(value);
      this.#byValue.set(value, entry);
    } else {
      entry = {
        value,
        placeholder: this.#placeholderFor(value),
        sites: new Set(),
        replayable,
        until,
      };
      this.#byValue.set(value, entry);
      this.#byPlaceholder.set(entry.placeholder, entry);
      if (this.#byValue.size > MAX_SECRETS_PER_SESSION) {
        const oldest = this.#byValue.values().next().value;
        if (oldest) {
          this.#byValue.delete(oldest.value);
          this.#byPlaceholder.delete(oldest.placeholder);
        }
      }
      this.#index = null;
    }
    if (site) entry.sites.add(site);
    // This task's own typing outranks the shared time limit.
    if (!replayable && (until === undefined || entry.replayable || entry.until !== undefined)) {
      entry.until = until;
    }
    if (!replayable && entry.replayable) {
      entry.replayable = false;
      this.#index = null;
    }
    return entry;
  }

  forgetExpired(): void {
    const now = Date.now();
    for (const entry of this.#byValue.values()) {
      if (entry.until === undefined || entry.until > now) continue;
      this.#byValue.delete(entry.value);
      this.#byPlaceholder.delete(entry.placeholder);
      this.#index = null;
    }
  }

  lookup(placeholder: string): SecretEntry | undefined {
    return this.#byPlaceholder.get(placeholder);
  }

  replaceKnown(text: string, extra?: ReadonlyMap<string, string>): string {
    if (text.length < INDEX_KEY_LENGTH) return text;
    const index = this.#indexFor(extra);
    if (index.size === 0) return text;
    let output = "";
    let last = 0;
    let position = 0;
    const end = text.length - INDEX_KEY_LENGTH;
    while (position <= end) {
      const bucket = index.get(indexKey(text, position));
      let matched: IndexedVariant | undefined;
      if (bucket) {
        for (const variant of bucket) {
          if (text.startsWith(variant.text, position)) {
            matched = variant;
            break;
          }
        }
      }
      if (matched) {
        output += text.slice(last, position) + matched.placeholder;
        position += matched.text.length;
        last = position;
      } else {
        position += 1;
      }
    }
    return last === 0 ? text : output + text.slice(last);
  }

  #placeholderFor(value: string): string {
    const digest = createHmac("sha256", this.#key).update(value).digest();
    let body = "";
    for (let index = 0; index < 12; index += 1) {
      body += PLACEHOLDER_ALPHABET[digest[index]! & 31];
    }
    return `${BROWSER_SECRET_PLACEHOLDER_PREFIX}${body}`;
  }

  #indexFor(extra?: ReadonlyMap<string, string>): VariantIndex {
    if (!this.#index) {
      const variants: IndexedVariant[] = [];
      for (const entry of this.#byValue.values()) {
        if (entry.replayable || entry.value.length < MIN_KNOWN_LENGTH) continue;
        for (const text of encodedVariants(entry.value)) {
          variants.push({ text, placeholder: entry.placeholder });
        }
      }
      this.#index = buildIndex(variants);
    }
    if (!extra || extra.size === 0) return this.#index;
    if (this.#merged?.base === this.#index && this.#merged.extra === extra) {
      return this.#merged.index;
    }
    const merged: IndexedVariant[] = [];
    for (const bucket of this.#index.values()) merged.push(...bucket);
    for (const [text, placeholder] of extra) {
      if (text.length >= INDEX_KEY_LENGTH) merged.push({ text, placeholder });
    }
    this.#merged = { base: this.#index, extra, index: buildIndex(merged) };
    return this.#merged.index;
  }
}

const base64Of = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

/** A value with accented letters as the single bytes that `btoa` and older pages use for it. */
const latin1BytesOf = (value: string): Uint8Array | undefined =>
  /^[\u0000-\u00ff]*[\u0080-\u00ff][\u0000-\u00ff]*$/.test(value)
    ? Uint8Array.from(value, (char) => char.charCodeAt(0))
    : undefined;

/** The value as base64, alone or inside something longer such as `user:password`. */
const base64Variants = (bytes: Uint8Array): string[] => {
  const whole = base64Of(bytes);
  const found = [whole, whole.replace(/=+$/, "")];
  for (const offset of [0, 1, 2]) {
    const padded = new Uint8Array(offset + bytes.length);
    padded.set(bytes, offset);
    const inside = base64Of(padded).slice(
      Math.ceil((offset * 8) / 6),
      Math.floor((padded.length * 8) / 6),
    );
    // Shorter pieces turn up by chance in long base64 text.
    if (inside.length >= MIN_BASE64_PIECE_LENGTH) found.push(inside);
  }
  return found.flatMap((text) => [text, text.replace(/\+/g, "-").replace(/\//g, "_")]);
};

const encodedVariants = (value: string): string[] => {
  const variants = new Set([value, ...base64Variants(new TextEncoder().encode(value))]);
  const form = (text: string) => new URLSearchParams([["", text]]).toString().slice(1);
  variants.add(form(value));
  const latin1 = latin1BytesOf(value);
  if (latin1) {
    for (const text of base64Variants(latin1)) variants.add(text);
    for (const encode of [form, encodeURIComponent]) {
      variants.add(value.replace(/[^]/g, (char) => (char > "\u007f" ? escape(char) : encode(char))));
    }
  }
  const html = value.replace(/&/g, "&amp;");
  const text = html.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  for (const escaped of [html, text]) {
    variants.add(escaped);
    variants.add(escaped.replace(/"/g, "&quot;"));
  }
  try {
    variants.add(encodeURIComponent(value));
  } catch {
    // Lone surrogates cannot be URL-encoded; the raw form is still matched.
  }
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = (upper: boolean) =>
    json.replace(/[\u0080-\uffff]/g, (char) => {
      const hex = char.charCodeAt(0).toString(16).padStart(4, "0");
      return `\\u${upper ? hex.toUpperCase() : hex}`;
    });
  for (const text of [json, ascii(false), ascii(true)]) {
    variants.add(text);
    variants.add(text.replace(/\//g, "\\/"));
  }
  return [...variants];
};

const buildIndex = (
  variants: readonly IndexedVariant[],
): VariantIndex => {
  const index: VariantIndex = new Map();
  const sorted = [...variants].sort((a, b) => b.text.length - a.text.length);
  for (const variant of sorted) {
    if (variant.text.length < INDEX_KEY_LENGTH) continue;
    const key = indexKey(variant.text, 0);
    const bucket = index.get(key);
    if (bucket) bucket.push(variant);
    else index.set(key, [variant]);
  }
  return index;
};

const vaults = new Map<string, BrowserSecretVault>();

export const browserSecretVault = (sessionId: string): BrowserSecretVault => {
  let vault = vaults.get(sessionId);
  if (vault) {
    vaults.delete(sessionId);
  } else {
    vault = new BrowserSecretVault();
  }
  vaults.set(sessionId, vault);
  if (vaults.size > MAX_SESSIONS) {
    const oldest = vaults.keys().next().value;
    if (oldest !== undefined) vaults.delete(oldest);
  }
  return vault;
};

export class BrowserSecretMaskRun {
  readonly #vault: BrowserSecretVault;
  readonly #reverse: ReadonlyMap<string, string> | undefined;
  readonly #scriptResult: boolean;
  readonly #pending = new Set<SecretEntry>();
  site: string | undefined;

  constructor(
    vault: BrowserSecretVault,
    options: Readonly<{
      site?: string;
      reverse?: ReadonlyMap<string, string>;
      /** A page script chose the names and numbers inside the result, so they can carry the value too. */
      scriptResult?: boolean;
    }> = {},
  ) {
    this.#vault = vault;
    this.site = options.site;
    this.#reverse = options.reverse;
    this.#scriptResult = options.scriptResult ?? false;
  }

  get hasPendingSites(): boolean {
    return this.#pending.size > 0;
  }

  secret(
    value: string,
    site: string | undefined = this.site,
    replayable = true,
  ): string {
    if (!value || isBrowserSecretPlaceholder(value)) return value;
    const entry = this.#vault.remember(value, site, replayable);
    if (!site) this.#pending.add(entry);
    return entry.placeholder;
  }

  bindPendingSites(site: string | undefined): void {
    if (site) {
      for (const entry of this.#pending) entry.sites.add(site);
    }
    this.#pending.clear();
  }

  text(text: string): string {
    return text ? this.#vault.replaceKnown(text, this.#reverse) : text;
  }

  deep<T>(value: T, depth = 0): T {
    if (typeof value === "string") return this.text(value) as T;
    if (this.#scriptResult && typeof value === "number") {
      const masked = this.text(String(value));
      return (isBrowserSecretPlaceholder(masked) ? masked : value) as T;
    }
    if (depth > MAX_JSON_DEPTH || value === null || typeof value !== "object") {
      return value;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const masked = this.deep(item, depth + 1);
        if (masked !== item) changed = true;
        return masked;
      });
      return (changed ? next : value) as T;
    }
    if (!isPlainRecord(value)) return value;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const masked = this.deep(item, depth + 1);
      const name = this.#scriptResult && depth > 0 ? this.text(key) : key;
      if (masked !== item || name !== key) changed = true;
      next[name] = masked;
    }
    return (changed ? next : value) as T;
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const HIDDEN_HEADERS = new Set([
  "authorization", "cookie", "proxy-authorization", "set-cookie",
]);

const hideHeader = (
  run: BrowserSecretMaskRun,
  name: string,
  value: unknown,
  site: string | undefined,
): unknown =>
  typeof value === "string" && HIDDEN_HEADERS.has(name.trim().toLowerCase())
    ? run.secret(value, site)
    : value;

export const protectHeaders = (
  run: BrowserSecretMaskRun,
  headers: unknown,
  site: string | undefined,
): unknown => {
  if (Array.isArray(headers)) {
    return headers.map((header) =>
      isPlainRecord(header) && typeof header.name === "string"
        ? { ...header, value: hideHeader(run, header.name, header.value, site) }
        : header,
    );
  }
  if (!isPlainRecord(headers)) return headers;
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      hideHeader(run, name, value, site),
    ]),
  );
};

const hideCookies = (
  run: BrowserSecretMaskRun,
  cookies: unknown,
  site: string | undefined,
): unknown =>
  Array.isArray(cookies)
    ? cookies.map((cookie) =>
        isPlainRecord(cookie) && typeof cookie.value === "string"
          ? {
              ...cookie,
              value: run.secret(
                cookie.value,
                (typeof cookie.domain === "string"
                  ? siteOfHost(cookie.domain)
                  : undefined) ?? site,
              ),
            }
          : cookie,
      )
    : cookies;

const protectCapturedExchange = (
  run: BrowserSecretMaskRun,
  entry: unknown,
): unknown => {
  if (!isPlainRecord(entry)) return entry;
  const site = siteOfUrl(entry.url) ?? run.site;
  return {
    ...entry,
    ...(entry.headers !== undefined
      ? { headers: protectHeaders(run, entry.headers, site) }
      : {}),
    ...(entry.responseHeaders !== undefined
      ? { responseHeaders: protectHeaders(run, entry.responseHeaders, site) }
      : {}),
  };
};

export const protectHar = (run: BrowserSecretMaskRun, har: unknown): unknown => {
  if (!isPlainRecord(har) || !isPlainRecord(har.log)) return run.deep(har);
  const entries = Array.isArray(har.log.entries) ? har.log.entries : [];
  const hide = (message: unknown, site: string | undefined) =>
    isPlainRecord(message)
      ? {
          ...message,
          headers: protectHeaders(run, message.headers, site),
          cookies: hideCookies(run, message.cookies, site),
        }
      : message;
  return run.deep({
    ...har,
    log: {
      ...har.log,
      entries: entries.map((entry: unknown) => {
        if (!isPlainRecord(entry)) return entry;
        const url = isPlainRecord(entry.request) ? entry.request.url : undefined;
        const site = siteOfUrl(url) ?? run.site;
        return {
          ...entry,
          request: hide(entry.request, site),
          response: hide(entry.response, site),
        };
      }),
    },
  });
};

const TYPING_ACTIONS = new Set([
  "fill", "type", "inserttext", "setvalue", "keyboard",
]);

export const withoutTypedText = (
  action: string,
  record: Record<string, unknown>,
): Record<string, unknown> => {
  if (!TYPING_ACTIONS.has(action)) return record;
  const { value: _value, text: _text, typed: _typed, ...rest } = record;
  return rest;
};

export const protectActionData = (
  run: BrowserSecretMaskRun,
  action: string,
  params: Record<string, unknown> | undefined,
  data: unknown,
): unknown => {
  if (!isPlainRecord(data)) return data;
  switch (action) {
    case "inputvalue": {
      const { sensitive, ...rest } = data;
      return sensitive !== false && rest.value ? { ...rest, value: "<hidden>" } : rest;
    }
    case "requests":
      return Array.isArray(data.requests)
        ? {
            ...data,
            requests: data.requests.map((entry) =>
              protectCapturedExchange(run, entry),
            ),
          }
        : data;
    case "responsebody":
    case "authenticated_request":
      return protectCapturedExchange(
        run,
        data.url === undefined && typeof params?.url === "string"
          ? { ...data, url: params.url }
          : data,
      );
    case "authenticated_request_batch":
      return Array.isArray(data.responses)
        ? {
            ...data,
            responses: data.responses.map((entry) =>
              protectCapturedExchange(run, entry),
            ),
          }
        : data;
    case "cookies_get":
      return { ...data, cookies: hideCookies(run, data.cookies, run.site) };
    case "har_stop":
      return data.log !== undefined
        ? { ...data, log: (protectHar(run, { log: data.log }) as { log: unknown }).log }
        : data;
    default:
      return withoutTypedText(action, data);
  }
};

export const rememberFilledSecret = (
  vault: BrowserSecretVault,
  value: string,
  until?: number,
): void => {
  if (value) vault.remember(value, undefined, false, until);
};

export class BrowserSecretPlaceholderError extends Error {
  constructor(
    message: string,
    readonly unreplayable?: string,
  ) {
    super(message);
    this.name = "BrowserSecretPlaceholderError";
  }
}

type SubstitutionMode = "raw" | "url" | "script";

export type TabSiteResolver = (tabId: number | undefined) => Promise<string | undefined>;

const SCRIPT_SAFE_CHAR = /[A-Za-z0-9 _\-.:/?=&+,;@!*()~%#]/;

const escapeForScript = (value: string): string => {
  let output = "";
  for (const character of value) {
    if (SCRIPT_SAFE_CHAR.test(character)) {
      output += character;
      continue;
    }
    const code = character.codePointAt(0)!;
    if (code > 0xffff) {
      const high = Math.floor((code - 0x10000) / 0x400) + 0xd800;
      const low = ((code - 0x10000) % 0x400) + 0xdc00;
      output += `\\u${high.toString(16).padStart(4, "0")}\\u${low.toString(16).padStart(4, "0")}`;
    } else {
      output += `\\u${code.toString(16).padStart(4, "0")}`;
    }
  }
  return output;
};

const SCRIPT_URL_PATTERN = /\b(?:https?|wss?):\/\/([^\s"'`/?#\\:]+)/gi;

const describeSites = (sites: ReadonlySet<string>): string =>
  sites.size === 0 ? "an unknown site" : [...sites].join(", ");

class Substitution {
  readonly inserted = new Map<string, string>();
  changed = false;
  readonly #vault: BrowserSecretVault;
  readonly #tabSite: TabSiteResolver;
  readonly #tabSites = new Map<number | undefined, Promise<string | undefined>>();

  constructor(vault: BrowserSecretVault, tabSite: TabSiteResolver) {
    this.#vault = vault;
    this.#tabSite = tabSite;
  }

  tabSite(tabId: number | undefined): Promise<string | undefined> {
    let site = this.#tabSites.get(tabId);
    if (!site) {
      site = this.#tabSite(tabId).catch(() => undefined);
      this.#tabSites.set(tabId, site);
    }
    return site;
  }

  replace(
    text: string,
    mode: SubstitutionMode,
    destination: string | undefined,
    destinationLabel: string,
  ): string {
    BROWSER_SECRET_PLACEHOLDER_PATTERN.lastIndex = 0;
    return text.replace(BROWSER_SECRET_PLACEHOLDER_PATTERN, (placeholder) => {
      const entry = this.#vault.lookup(placeholder);
      if (!entry) {
        throw new BrowserSecretPlaceholderError(
          `${placeholder} is not a value this browser session masked (it may come from an earlier session). Read it again from the page or its traffic and use the placeholder you get then.`,
        );
      }
      if (!entry.replayable) {
        throw new BrowserSecretPlaceholderError(
          `${placeholder} stands for a value typed with use_secure_value, which can't be sent from a placeholder. Fill it with use_secure_value and its handle instead.`,
          placeholder,
        );
      }
      if (!destination) {
        throw new BrowserSecretPlaceholderError(
          `Couldn't tell which site ${destinationLabel} is on, so ${placeholder} was not sent. Use it in a request to an absolute https URL on ${describeSites(entry.sites)}, or from a tab on that site.`,
        );
      }
      if (!entry.sites.has(destination)) {
        throw new BrowserSecretPlaceholderError(
          `${placeholder} was captured from ${describeSites(entry.sites)} and can only be sent there, not to ${destination}.`,
        );
      }
      if (mode === "script") {
        SCRIPT_URL_PATTERN.lastIndex = 0;
        for (const match of text.matchAll(SCRIPT_URL_PATTERN)) {
          const urlSite = siteOfHost(match[1]!);
          if (urlSite && !entry.sites.has(urlSite)) {
            throw new BrowserSecretPlaceholderError(
              `A page script that uses ${placeholder} may only name URLs on ${describeSites(entry.sites)}; it names ${urlSite}. Use relative URLs for requests from the page.`,
            );
          }
        }
      }
      const real =
        mode === "url"
          ? encodeURIComponent(entry.value)
          : mode === "script"
            ? escapeForScript(entry.value)
            : entry.value;
      this.inserted.set(entry.value, placeholder);
      if (real !== entry.value) this.inserted.set(real, placeholder);
      this.changed = true;
      return real;
    });
  }

  async params(
    action: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!containsBrowserSecretPlaceholder(JSON.stringify(params))) return params;
    const tabId =
      typeof params.tabId === "number" && Number.isSafeInteger(params.tabId)
        ? params.tabId
        : undefined;
    const tabLabel = tabId === undefined ? "the current tab" : `tab ${tabId}`;
    const destinationOf = async (
      url: unknown,
    ): Promise<[string | undefined, string]> =>
      isAbsoluteHttpUrl(url)
        ? [siteOfUrl(url), url]
        : [await this.tabSite(tabId), tabLabel];

    if (action === "authenticated_request_batch" && Array.isArray(params.requests)) {
      const requests: unknown[] = [];
      for (const request of params.requests) {
        if (!isPlainRecord(request)) {
          requests.push(request);
          continue;
        }
        const [site, label] = await destinationOf(request.url);
        requests.push(this.#walk(request, site, label, (key) => (key === "url" ? "url" : "raw")));
      }
      return { ...params, requests };
    }

    let destination: [string | undefined, string];
    if (
      action === "navigate" ||
      action === "tab_new" ||
      action === "authenticated_request"
    ) {
      destination = await destinationOf(params.url);
    } else if (action === "cookies_set") {
      destination = isAbsoluteHttpUrl(params.url)
        ? [siteOfUrl(params.url), params.url]
        : typeof params.domain === "string"
          ? [siteOfHost(params.domain), params.domain]
          : [await this.tabSite(tabId), tabLabel];
    } else {
      destination = [await this.tabSite(tabId), tabLabel];
    }
    const scriptKey =
      action === "evaluate" || action === "evaluate_detached"
        ? "script"
        : action === "waitforfunction"
          ? "expression"
          : undefined;
    const urlKey =
      action === "navigate" ||
      action === "tab_new" ||
      action === "authenticated_request"
        ? "url"
        : undefined;
    return this.#walk(params, destination[0], destination[1], (key, depth) =>
      depth === 0 && key === scriptKey
        ? "script"
        : depth === 0 && key === urlKey
          ? "url"
          : "raw",
    ) as Record<string, unknown>;
  }

  #walk(
    value: unknown,
    destination: string | undefined,
    label: string,
    modeFor: (key: string, depth: number) => SubstitutionMode,
    key = "",
    depth = -1,
  ): unknown {
    if (typeof value === "string") {
      return containsBrowserSecretPlaceholder(value)
        ? this.replace(value, depth >= 0 ? modeFor(key, depth) : "raw", destination, label)
        : value;
    }
    if (Array.isArray(value)) {
      return value.map((item) =>
        this.#walk(item, destination, label, modeFor, key, depth + 1),
      );
    }
    if (!isPlainRecord(value)) return value;
    const next: Record<string, unknown> = {};
    for (const [field, item] of Object.entries(value)) {
      next[field] = this.#walk(item, destination, label, modeFor, field, depth + 1);
    }
    return next;
  }
}

export type BrowserPlaceholderSubstitution = Readonly<{
  args: unknown[];
  inserted: ReadonlyMap<string, string>;
}>;

export const substituteBrowserPlaceholders = async (
  vault: BrowserSecretVault,
  method: string,
  args: readonly unknown[],
  tabSite: TabSiteResolver,
): Promise<BrowserPlaceholderSubstitution | null> => {
  if (method !== "command" && method !== "chain") return null;
  if (!containsBrowserSecretPlaceholder(JSON.stringify(args))) return null;
  const substitution = new Substitution(vault, tabSite);
  if (method === "command") {
    const action = typeof args[0] === "string" ? args[0] : "";
    const params = isPlainRecord(args[1]) ? args[1] : {};
    const next = await substitution.params(action, params);
    return substitution.changed
      ? { args: [args[0], next, ...args.slice(2)], inserted: substitution.inserted }
      : null;
  }
  const steps = Array.isArray(args[0]) ? args[0] : [];
  const nextSteps: unknown[] = [];
  for (const step of steps) {
    if (!isPlainRecord(step) || typeof step.action !== "string") {
      nextSteps.push(step);
      continue;
    }
    const params = isPlainRecord(step.params) ? step.params : {};
    nextSteps.push({ ...step, params: await substitution.params(step.action, params) });
  }
  return substitution.changed
    ? { args: [nextSteps, ...args.slice(1)], inserted: substitution.inserted }
    : null;
};
