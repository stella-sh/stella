import {
  acquire,
  connect,
  sessions,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Locator,
  type Page,
} from "@cloudflare/playwright";
import { collectElements, type RawElement } from "./collect-elements.page.js";
import { GatewayError } from "./errors.js";
import { browserNetworkPolicy } from "./network-policy.js";
import type { LiveViewViewport } from "./protocol.js";
import {
  SENSITIVE_OBSERVATION_SELECTOR,
  UNRENDERED_OBSERVATION_SELECTOR,
  redactVisibleText,
  sanitizePageUrl,
} from "./safe-observation.js";
import {
  ELEMENT_REF_ATTRIBUTE,
  exactRoleSelector,
  toPlaywrightSelector,
} from "./selectors.js";
import { topPageAnswer } from "./sign-in-site.js";
import { trustedVerifyPageResult } from "./trusted-verification.js";
import type {
  BrowserBackend,
  BrowserCookie,
  BrowserHandoff,
  BrowserStorageCapture,
  HandoffState,
  NetworkEntry,
  RemoteCloseOutcome,
  SafeElement,
  SafeObservation,
  SafeScreenshot,
  SafeTab,
  ScreenshotRequest,
  ScrollRequest,
  SignInState,
  TrustedVerification,
  TrustedVerificationState,
} from "./browser-provider.js";
import {
  isBrowserStorageSnapshot,
  type BrowserStorageCookie,
  type BrowserStorageOrigin,
  type BrowserStorageSnapshot,
} from "./browser-provider.js";

type BrowserWorker = { fetch: typeof fetch };

const boundedString = (value: unknown, maximum: number): string => {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > maximum ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new GatewayError("bad_request", 400);
  }
  return value;
};

const safeTitle = (value: string): string =>
  redactVisibleText(value).slice(0, 512);

const SENSITIVE_CONTROL_PATTERN =
  "(?:password|email|tel|username|one-time-code|otp|token|secret|passkey|cc-)";

const MAX_OBSERVED_ELEMENTS = 150;
const SCREENSHOT_MAX_BYTES = 6 * 1024 * 1024;
const NETWORK_LOG_SIZE = 500;
const NETWORK_BODY_RETAINED = 100;
const RESPONSE_BODY_MAX_CHARS = 8 * 1024 * 1024;
const STORAGE_CAPTURE_TIMEOUT_MS = 15_000;
const COOKIE_CAPTURE_TIMEOUT_MS = 5_000;
const STORAGE_RESTORE_TIMEOUT_MS = 10_000;
const STORAGE_PROBE_BUDGET_MS = 6_000;

class CaptureTimeout extends Error {}

const withinTime = async <T>(work: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CaptureTimeout("timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const logStorageFailure = (
  event: "storage_capture_failed" | "storage_restore_failed",
  stage: "everything" | "indexed_db" | "local_storage" | "cookies",
  error: unknown,
): void => {
  const [firstLine = "", secondLine = ""] = (error instanceof Error ? error.message : String(error)).split("\n");
  const reason = firstLine.endsWith("Error setting storage state:") ? secondLine : firstLine;
  console.error(
    JSON.stringify({
      service: "browser-gateway",
      event,
      stage,
      reason: redactVisibleText(reason.replace(/[a-z][a-z+.-]*:\/\/\S+/giu, "<url>")).slice(0, 200),
    }),
  );
};




const inBatches = async <T>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<unknown>,
): Promise<void> => {
  for (let start = 0; start < items.length; start += size) {
    await Promise.all(items.slice(start, start + size).map(work));
  }
};

const databaseKey = (origin: string, database: unknown): string =>
  JSON.stringify([origin, (database as { name?: unknown } | null)?.name]);

const withoutDatabases = (
  origins: readonly BrowserStorageOrigin[],
  left: ReadonlySet<string>,
): BrowserStorageOrigin[] =>
  origins.map((entry) => ({
    ...entry,
    ...(entry.indexedDB
      ? { indexedDB: entry.indexedDB.filter((database) => !left.has(databaseKey(entry.origin, database))) }
      : {}),
  }));

const openContext = async (
  browser: Browser,
  storageState: BrowserStorageSnapshot | undefined,
  timeoutMs = STORAGE_RESTORE_TIMEOUT_MS,
): Promise<BrowserContext> => {
  const opening = browser.newContext(storageState ? { storageState } : undefined);
  return await withinTime(opening, timeoutMs).catch((error) => {
    if (error instanceof CaptureTimeout) {
      void opening.then((late) => late.close()).catch(() => undefined);
    }
    throw error;
  });
};

const acceptedCookies = async (
  browser: Browser,
  cookies: readonly BrowserStorageCookie[],
): Promise<BrowserStorageCookie[]> => {
  const context = await openContext(browser, undefined);
  const refused = new Set<BrowserStorageCookie>();
  try {
    await context.addCookies([...cookies]).catch(() =>
      inBatches(cookies, 20, (cookie) =>
        context.addCookies([cookie]).catch(() => void refused.add(cookie)),
      ),
    );
  } finally {
    await context.close().catch(() => undefined);
  }
  return cookies.filter((cookie) => !refused.has(cookie));
};

// Playwright saves databases it can't put back (Facebook's have binary keys), and one of them fails the whole
// context. Those are left out for good; what merely couldn't be tried stays in the saved profile.
const contextWithStorage = async (
  browser: Browser,
  saved: BrowserStorageSnapshot | undefined,
  unrestorable: Set<string>,
): Promise<{ context: BrowserContext; partly: boolean }> => {
  if (!saved) return { context: await openContext(browser, undefined), partly: false };
  const origins = withoutDatabases(saved.origins, unrestorable);
  try {
    return { context: await openContext(browser, { cookies: saved.cookies, origins }), partly: false };
  } catch (error) {
    logStorageFailure("storage_restore_failed", "everything", error);
    if (!browser.isConnected()) throw error;
  }
  const cookies = await acceptedCookies(browser, saved.cookies);
  const untried = new Set<string>();
  const giveUpAt = Date.now() + STORAGE_PROBE_BUDGET_MS;
  const databases = origins.flatMap(({ origin, indexedDB }) =>
    (indexedDB ?? []).map((database) => ({ origin, database, key: databaseKey(origin, database) })),
  );
  await inBatches(databases, 6, async ({ origin, database, key }) => {
    const left = giveUpAt - Date.now();
    if (left <= 0) return untried.add(key);
    return await openContext(
      browser,
      { cookies: [], origins: [{ origin, localStorage: [], indexedDB: [database] }] },
      left,
    ).then(
      (context) => context.close().catch(() => undefined),
      (error) =>
        (String(error).includes("Unable to restore IndexedDB") ? unrestorable : untried).add(key),
    );
  });
  const attempts = [
    { stage: "indexed_db", origins: withoutDatabases(withoutDatabases(origins, unrestorable), untried) },
    {
      stage: "local_storage",
      origins: origins.map(({ origin, localStorage }) => ({ origin, localStorage })),
    },
    { stage: "cookies", origins: [] },
  ] as const;
  for (const [index, attempt] of attempts.entries()) {
    try {
      const context = await openContext(browser, { cookies, origins: [...attempt.origins] });
      return { context, partly: index > 0 || untried.size > 0 };
    } catch (error) {
      logStorageFailure("storage_restore_failed", attempt.stage, error);
      if (!browser.isConnected()) throw error;
    }
  }
  throw new GatewayError("browser_unavailable", 503);
};

const safeElement = (raw: RawElement): SafeElement => {
  const name = redactVisibleText(raw.name ?? "").slice(0, 120);
  const nameIsPublic = name === raw.name;
  const selector =
    raw.id && !raw.id.includes("@")
      ? `#${raw.id}`
      : raw.testId
        ? `[data-testid="${raw.testId}"]`
        : nameIsPublic && name
          ? exactRoleSelector(raw.role, name)
          : undefined;
  const href = raw.href ? sanitizePageUrl(raw.href) : "";
  return {
    ref: raw.ref,
    role: raw.role,
    name,
    ...(selector ? { selector } : {}),
    ...(href ? { href } : {}),
    ...(raw.checked !== undefined ? { checked: raw.checked } : {}),
    ...(raw.disabled ? { disabled: true } : {}),
    ...(raw.sensitive ? { sensitive: true } : {}),
  };
};

const shutDownBrowser = async (browser: Browser): Promise<void> => {
  try {
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send("Browser.close");
  } catch {
    // Browser.close normally races the connection shutdown.
  }
  await browser.close().catch(() => undefined);
};

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
};

const trustedVerifyPage = async (
  page: Page,
  verification: TrustedVerification,
  expectedState: TrustedVerificationState,
): Promise<boolean> =>
  (await trustedVerifyPageResult(page, verification, expectedState)).verified;

export class CloudflarePlaywrightProvider implements BrowserBackend {
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private cdp: CDPSession | undefined;
  private currentSessionId: string | undefined;
  private currentPolicyDigest: string | undefined;
  // Cloudflare's `Cloudflare.handoff` command renders its own "Human Intervention Required" panel over Live View.
  private activeHandoffId: string | undefined;
  private network: Array<{
    entry: NetworkEntry;
    response?: import("@cloudflare/playwright").Response;
  }> = [];
  private allowedDomains: readonly string[] | undefined;
  private readonly blockedOrigins = new Set<string>();
  private readonly unrestorable = new Set<string>();
  /** Unknown until this instance restores a profile itself. */
  restoredPartly: boolean | undefined;
  private topPageLeftOrigin = false;
  private closePopup: ((popup: Page) => void) | undefined;
  private liveViewport: LiveViewViewport | undefined;

  constructor(
    private readonly endpoint: BrowserWorker,
    private readonly keepAliveMs: number,
  ) {}

  sessionId(): string | undefined {
    return this.currentSessionId;
  }

  policyDigest(): string | undefined {
    return this.currentPolicyDigest;
  }

  async reattach(
    sessionId: string,
    policyDigest?: string,
  ): Promise<"attached" | "absent" | "unavailable"> {
    if (
      this.browser &&
      this.context &&
      this.currentSessionId === sessionId &&
      this.browser.isConnected()
    ) {
      return "attached";
    }
    let browser: Browser;
    try {
      browser = await connect(this.endpoint, sessionId);
    } catch {
      return (await this.remoteSessionIsActive(sessionId))
        ? "unavailable"
        : "absent";
    }
    const existingContext =
      browser.contexts().find((ctx) => ctx.pages().length > 0) ??
      browser.contexts()[0];
    if (!existingContext) {
      await browser.close().catch(() => undefined);
      return (await this.remoteSessionIsActive(sessionId))
        ? "unavailable"
        : "absent";
    }
    await this.closeContext();
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = undefined;
    }
    this.browser = browser;
    this.restoredPartly = undefined;
    this.context = existingContext;
    this.page = existingContext.pages()[0];
    this.currentSessionId = sessionId;
    this.currentPolicyDigest = policyDigest;
    this.recordNetwork(existingContext);
    return "attached";
  }

  async ensure(args: {
    sessionId?: string;
    storageState?: BrowserStorageSnapshot;
    loadStorageState?: () => Promise<BrowserStorageSnapshot | undefined>;
    allowedOrigins: readonly string[];
    signInOrigin?: string;
    beforeAcquire?: () => Promise<void>;
    onSessionAcquired: (sessionId: string, policyDigest: string) => void;
  }): Promise<void> {
    const { digest: policyDigest, guardrails } = await browserNetworkPolicy(
      args.allowedOrigins,
      args.signInOrigin,
    );
    this.allowedDomains = guardrails?.allowedDomains;
    if (
      this.browser &&
      this.context &&
      this.page &&
      this.currentPolicyDigest === policyDigest &&
      this.browser.isConnected()
    ) {
      return;
    }
    await this.closeContext();
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = undefined;
    }

    let browser: Browser | undefined;
    if (args.sessionId) {
      try {
        browser = await connect(this.endpoint, args.sessionId);
        this.currentSessionId = args.sessionId;
      } catch {
        browser = undefined;
      }
    }
    if (browser) {
      const existingContext = browser
        .contexts()
        .find((ctx) => ctx.pages().length > 0);
      if (existingContext) {
        this.browser = browser;
        this.restoredPartly = undefined;
        this.context = existingContext;
        this.page = existingContext.pages()[0];
        this.currentPolicyDigest = policyDigest;
        this.recordNetwork(existingContext);
        return;
      }
    }

    const storageState = args.loadStorageState
      ? await args.loadStorageState()
      : args.storageState;

    if (!browser) {
      await args.beforeAcquire?.();
      let acquired: { sessionId: string };
      try {
        acquired = await acquire(this.endpoint, {
          keep_alive: this.keepAliveMs,
          recording: false,
          ...(guardrails ? { guardrails } : {}),
        });
      } catch {
        throw new GatewayError("browser_unavailable", 503);
      }
      this.currentSessionId = acquired.sessionId;
      this.currentPolicyDigest = policyDigest;
      args.onSessionAcquired(acquired.sessionId, policyDigest);
      try {
        browser = await connect(this.endpoint, acquired.sessionId);
      } catch {
        await this.closeRemote(acquired.sessionId).catch(() => undefined);
        throw new GatewayError("browser_unavailable", 503);
      }
    }
    this.browser = browser;
    this.currentPolicyDigest = policyDigest;
    try {
      const { context, partly } = await contextWithStorage(browser, storageState, this.unrestorable);
      this.context = context;
      this.restoredPartly = partly;
      this.recordNetwork(this.context);
      this.page = this.context.pages()[0] ?? (await this.context.newPage());
    } catch {
      await this.closeRemote();
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  private recordNetwork(context: BrowserContext): void {
    this.network = [];
    const byRequest = new WeakMap<
      import("@cloudflare/playwright").Request,
      { entry: NetworkEntry; response?: import("@cloudflare/playwright").Response }
    >();
    const retainedBodies: Array<{
      entry: NetworkEntry;
      response?: import("@cloudflare/playwright").Response;
    }> = [];
    const remember = (
      request: import("@cloudflare/playwright").Request,
      update: Partial<NetworkEntry>,
      response?: import("@cloudflare/playwright").Response,
    ) => {
      let item = byRequest.get(request);
      if (!item) {
        item = {
          entry: {
            url: request.url(),
            method: request.method(),
            resourceType: request.resourceType(),
          },
        };
        byRequest.set(request, item);
        this.network.push(item);
        if (this.network.length > NETWORK_LOG_SIZE) this.network.shift();
      }
      item.entry = { ...item.entry, ...update };
      if (response) {
        if (!item.response) {
          retainedBodies.push(item);
          while (retainedBodies.length > NETWORK_BODY_RETAINED) {
            const stale = retainedBodies.shift();
            if (stale) delete stale.response;
          }
        }
        item.response = response;
      }
    };
    context.on("request", (request) => remember(request, {}));
    context.on("response", (response) =>
      remember(
        response.request(),
        { status: response.status(), ok: response.ok() },
        response,
      ),
    );
    context.on("requestfailed", (request) => {
      remember(request, { failure: request.failure()?.errorText ?? "failed" });
      if (/^(stylesheet|script)$/u.test(request.resourceType())) this.noteBlocked(request.url());
    });
    context.on("request", (request) => {
      if (request.isNavigationRequest() && !request.frame().parentFrame()) this.blockedOrigins.clear();
    });
  }

  private noteBlocked(url: string): void {
    const { hostname, origin } = new URL(url);
    const covered = this.allowedDomains?.some((domain) =>
      domain.startsWith("*.") ? hostname.endsWith(domain.slice(1)) : hostname === domain,
    );
    if (covered === false && this.blockedOrigins.size < 10) this.blockedOrigins.add(origin);
  }

  pageUrl(): string | undefined {
    return this.page?.url();
  }

  private requiredPage(): Page {
    if (!this.page) throw new GatewayError("browser_unavailable", 503);
    return this.page;
  }

  private async observation(
    page = this.requiredPage(),
  ): Promise<SafeObservation> {
    try {
      const [title, text, rawElements] = await Promise.all([
        page.title(),
        page
          .locator("body")
          .evaluate((element, selector) => {
            const clone = element.cloneNode(true) as unknown as {
              querySelectorAll(selector: string): Iterable<{ remove(): void }>;
              innerText?: string;
              textContent?: string | null;
            };
            for (const left of clone.querySelectorAll(selector)) {
              left.remove();
            }
            return clone.innerText || clone.textContent || "";
          }, `${UNRENDERED_OBSERVATION_SELECTOR},${SENSITIVE_OBSERVATION_SELECTOR}`)
          .catch(() => ""),
        page
          .locator("body")
          .evaluate(collectElements, {
            attribute: ELEMENT_REF_ATTRIBUTE,
            max: MAX_OBSERVED_ELEMENTS,
            sensitive: SENSITIVE_CONTROL_PATTERN,
          })
          .catch((): RawElement[] => []),
      ]);
      return {
        url: sanitizePageUrl(page.url()),
        title: safeTitle(title),
        // innerText excludes form control values.
        text: redactVisibleText(text),
        elements: rawElements.map(safeElement),
        ...(this.blockedOrigins.size ? { blockedOrigins: [...this.blockedOrigins] } : {}),
      };
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async navigate(url: string): Promise<SafeObservation> {
    try {
      await this.requiredPage().goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      return await this.observation();
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  observe(): Promise<SafeObservation> {
    return this.observation();
  }

  async history(
    direction: "back" | "forward" | "reload",
  ): Promise<SafeObservation> {
    const page = this.requiredPage();
    const options = { waitUntil: "domcontentloaded" as const, timeout: 30_000 };
    try {
      if (direction === "back") await page.goBack(options);
      else if (direction === "forward") await page.goForward(options);
      else await page.reload(options);
      return await this.observation();
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  private async safeAgentLocator(selector: string): Promise<Locator> {
    return this.requiredPage().locator(
      toPlaywrightSelector(boundedString(selector, 4_096)),
    );
  }

  async click(selector: string): Promise<void> {
    try {
      await (
        await this.safeAgentLocator(selector)
      ).click({
        timeout: 15_000,
      });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async fill(selector: string, value: string): Promise<void> {
    try {
      const locator = await this.safeAgentLocator(selector);
      if (typeof value !== "string" || value.length > 65_536) {
        throw new GatewayError("bad_request", 400);
      }
      await locator.fill(value, { timeout: 15_000 });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async press(selector: string, key: string): Promise<void> {
    try {
      await (
        await this.safeAgentLocator(selector)
      ).press(boundedString(key, 64), { timeout: 15_000 });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async select(selector: string, value: string): Promise<void> {
    try {
      await (
        await this.safeAgentLocator(selector)
      ).selectOption(boundedString(value, 1_024), { timeout: 15_000 });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async wait(selector: string, timeoutMs: number): Promise<void> {
    try {
      await this.requiredPage()
        .locator(toPlaywrightSelector(boundedString(selector, 4_096)))
        .first()
        .waitFor({ state: "visible", timeout: timeoutMs });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async hover(selector: string): Promise<void> {
    try {
      await (await this.safeAgentLocator(selector)).hover({ timeout: 15_000 });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async scroll(request: ScrollRequest): Promise<void> {
    try {
      if (request.selector) {
        await (
          await this.safeAgentLocator(request.selector)
        ).scrollIntoViewIfNeeded({ timeout: 15_000 });
        return;
      }
      const delta = request.amount;
      await this.requiredPage().mouse.wheel(
        request.direction === "left" ? -delta : request.direction === "right" ? delta : 0,
        request.direction === "up" ? -delta : request.direction === "down" ? delta : 0,
      );
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async setChecked(selector: string, checked: boolean): Promise<void> {
    try {
      await (await this.safeAgentLocator(selector)).setChecked(checked, {
        timeout: 15_000,
      });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async text(selector: string): Promise<string> {
    try {
      return await (await this.safeAgentLocator(selector)).innerText({
        timeout: 15_000,
      });
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async screenshot(request: ScreenshotRequest): Promise<SafeScreenshot> {
    const page = this.requiredPage();
    try {
      const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
      let bytes: Uint8Array | undefined;
      for (const quality of [80, 55, 30]) {
        bytes = await page.screenshot({
          type: "jpeg",
          quality,
          fullPage: request.fullPage,
          timeout: 30_000,
          animations: "disabled",
        });
        if (bytes.byteLength <= SCREENSHOT_MAX_BYTES) break;
      }
      if (!bytes || bytes.byteLength > SCREENSHOT_MAX_BYTES) {
        throw new GatewayError("browser_unavailable", 503);
      }
      return {
        mimeType: "image/jpeg",
        data: base64(bytes),
        width: viewport.width,
        height: viewport.height,
      };
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async evaluate(script: string, arg: unknown): Promise<unknown> {
    const page = this.requiredPage();
    const source = `(async () => {
      const __stellaValue = (${script}\n);
      return typeof __stellaValue === "function"
        ? await __stellaValue(${JSON.stringify(arg ?? null)})
        : await __stellaValue;
    })()`;
    try {
      return (await page.evaluate(source)) ?? null;
    } catch (error) {
      const message =
        error instanceof Error ? error.message.split("\n")[0] ?? "" : "";
      throw new GatewayError("evaluation_failed", 422, message.slice(0, 2_000));
    }
  }

  async cookies(urls?: readonly string[]): Promise<readonly BrowserCookie[]> {
    if (!this.context) throw new GatewayError("browser_unavailable", 503);
    try {
      return (await this.context.cookies(
        urls ? [...urls] : undefined,
      )) as readonly BrowserCookie[];
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async setCookies(cookies: readonly BrowserCookie[]): Promise<void> {
    if (!this.context) throw new GatewayError("browser_unavailable", 503);
    try {
      await this.context.addCookies(
        cookies as Parameters<BrowserContext["addCookies"]>[0],
      );
    } catch {
      throw new GatewayError("bad_request", 400);
    }
  }

  async clearCookies(): Promise<void> {
    if (!this.context) throw new GatewayError("browser_unavailable", 503);
    try {
      await this.context.clearCookies();
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async requests(limit: number): Promise<readonly NetworkEntry[]> {
    return this.network.slice(-limit).map((item) => ({
      ...item.entry,
      bodyAvailable: Boolean(item.response),
    }));
  }

  async responseBody(url: string): Promise<Readonly<{ url: string; status: number; body: string }>> {
    const item = [...this.network]
      .reverse()
      .find((candidate) => candidate.response && candidate.entry.url === url);
    if (!item?.response) throw new GatewayError("not_found", 404);
    try {
      const body = await item.response.text();
      return {
        url,
        status: item.response.status(),
        body: body.slice(0, RESPONSE_BODY_MAX_CHARS),
      };
    } catch {
      throw new GatewayError("not_found", 404);
    }
  }

  async tabs(): Promise<readonly SafeTab[]> {
    if (!this.context) throw new GatewayError("browser_unavailable", 503);
    const pages = this.context.pages().slice(0, 16);
    return Promise.all(
      pages.map(async (page, index) => ({
        tabId: String(index),
        url: sanitizePageUrl(page.url()),
        title: safeTitle(await page.title().catch(() => "")),
        active: page === this.page,
      })),
    );
  }

  async focusTab(tabId: string): Promise<void> {
    if (!this.context || !/^\d{1,2}$/u.test(tabId)) {
      throw new GatewayError("bad_request", 400);
    }
    const page = this.context.pages()[Number(tabId)];
    if (!page) throw new GatewayError("not_found", 404);
    this.page = page;
    await page.bringToFront();
  }

  async storageState(): Promise<BrowserStorageCapture> {
    const context = this.context;
    if (!context) throw new GatewayError("browser_unavailable", 503);
    for (const indexedDB of [true, false]) {
      try {
        const storageState: unknown = await withinTime(
          context.storageState({ indexedDB }),
          STORAGE_CAPTURE_TIMEOUT_MS,
        );
        if (!isBrowserStorageSnapshot(storageState)) throw new Error("unexpected shape");
        return {
          storageState: {
            cookies: storageState.cookies,
            origins: withoutDatabases(storageState.origins, this.unrestorable),
          },
          captured: indexedDB ? "everything" : "cookies_and_local_storage",
        };
      } catch (error) {
        logStorageFailure("storage_capture_failed", indexedDB ? "indexed_db" : "local_storage", error);
        if (error instanceof CaptureTimeout) break;
      }
    }
    try {
      const storageState: unknown = {
        cookies: await withinTime(context.cookies(), COOKIE_CAPTURE_TIMEOUT_MS),
        origins: [],
      };
      if (!isBrowserStorageSnapshot(storageState)) throw new Error("unexpected shape");
      return { storageState, captured: "cookies" };
    } catch (error) {
      logStorageFailure("storage_capture_failed", "cookies", error);
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async verifyImportedStorageState(args: {
    storageState: BrowserStorageSnapshot;
    verification: TrustedVerification;
  }): Promise<void> {
    let temporaryBrowser: Browser | undefined;
    let temporaryContext: BrowserContext | undefined;
    try {
      const acquired = await acquire(this.endpoint, {
        keep_alive: Math.min(this.keepAliveMs, 60_000),
        recording: false,
      });
      temporaryBrowser = await connect(this.endpoint, acquired.sessionId);
      ({ context: temporaryContext } = await contextWithStorage(temporaryBrowser, args.storageState, new Set()));
      const page =
        temporaryContext.pages()[0] ?? (await temporaryContext.newPage());
      await page.goto(args.verification.resumeUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      const result = await trustedVerifyPageResult(
        page,
        args.verification,
        "authenticated",
      );
      if (!result.verified) {
        console.error(
          JSON.stringify({
            service: "cloudflare-playwright-provider",
            event: "imported_session_verification_failed",
            originMatches: result.originMatches,
            authenticatedVisible: result.authenticatedVisible,
            loggedOutVisible: result.loggedOutVisible,
          }),
        );
        throw new GatewayError("verification_failed", 409);
      }
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError("browser_unavailable", 503);
    } finally {
      await temporaryContext?.close().catch(() => undefined);
      if (temporaryBrowser) {
        try {
          const cdp = await temporaryBrowser.newBrowserCDPSession();
          await cdp.send("Browser.close");
        } catch {
          // Browser.close normally races the temporary connection shutdown.
        }
        await temporaryBrowser.close().catch(() => undefined);
      }
    }
  }

  private async handoffCdp(): Promise<CDPSession> {
    if (this.cdp) return this.cdp;
    if (!this.context) throw new GatewayError("browser_unavailable", 503);
    try {
      this.cdp = await this.context.newCDPSession(this.requiredPage());
      return this.cdp;
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async startHandoff(args: {
    expectedOrigin: string;
    resumeUrl: string;
  }): Promise<BrowserHandoff> {
    try {
      this.activeHandoffId = undefined;
      this.topPageLeftOrigin = false;
      const targetId = await this.lockTopPage(args.expectedOrigin, args.resumeUrl);
      const handoffId = crypto.randomUUID();
      this.activeHandoffId = handoffId;
      return { handoffId, targetId };
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  // Playwright's route() sees only the first request of a redirect chain; Fetch pauses every hop.
  private async lockTopPage(
    expectedOrigin: string,
    resumeUrl: string,
  ): Promise<string> {
    const context = this.context;
    const page = this.requiredPage();
    if (!context) throw new GatewayError("browser_unavailable", 503);
    const cdp = await this.handoffCdp();
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    const sentBack = new Set<string>();
    cdp.on("Fetch.requestPaused", (event) => {
      const { requestId, redirectedRequestId } = event;
      const alreadySentBack =
        redirectedRequestId !== undefined && sentBack.has(redirectedRequestId);
      const answer =
        event.frameId === targetInfo.targetId
          ? topPageAnswer({
              requestUrl: event.request.url,
              expectedOrigin,
              redirected: redirectedRequestId !== undefined,
              alreadySentBack,
            })
          : "continue";
      if (alreadySentBack || answer === "send_back") sentBack.add(requestId);
      const answered =
        answer === "continue"
          ? cdp.send("Fetch.continueRequest", { requestId })
          : answer === "send_back"
            ? cdp.send("Fetch.fulfillRequest", {
                requestId,
                responseCode: 302,
                responseHeaders: [{ name: "Location", value: resumeUrl }],
              })
            : cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 204 });
      void answered.catch(() => undefined);
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame() || !/^https?:/u.test(frame.url())) return;
      if (new URL(frame.url()).origin === expectedOrigin) return;
      this.topPageLeftOrigin = true;
      void page.goto("about:blank").catch(() => undefined);
    });
    // Live View shows one tab, so the person can't see what a popup asks for.
    this.closePopup = (popup) => {
      if (popup === page) return;
      void popup
        .close()
        .then(() => this.restoreLiveViewport(page, cdp))
        .catch(() => undefined);
    };
    context.on("page", this.closePopup);
    await cdp.send("Page.setPrerenderingAllowed", { isAllowed: false });
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document" }],
    });
    if (new URL(page.url()).origin !== expectedOrigin) {
      throw new GatewayError("navigation_denied", 403);
    }
    return targetInfo.targetId;
  }

  // Chrome resizes the window shortly after a popup closes, which crops Live View.
  private async restoreLiveViewport(page: Page, cdp: CDPSession): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const viewport = this.liveViewport;
      if (!viewport) return;
      const { bounds } = await cdp.send("Browser.getWindowForTarget");
      if (bounds.width === viewport.width && bounds.height === viewport.height) continue;
      // Playwright skips a resize to the size it last set.
      await page.setViewportSize({ ...viewport, height: viewport.height + 1 });
      await page.setViewportSize(viewport);
      return;
    }
  }

  private releasePopups(): void {
    if (this.closePopup) this.context?.off("page", this.closePopup);
    this.closePopup = undefined;
  }

  async renewLiveView(
    liveViewTtlMs: number,
    targetId?: string,
    viewport?: LiveViewViewport,
  ): Promise<string> {
    try {
      if (this.topPageLeftOrigin) {
        throw new GatewayError("verification_failed", 409);
      }
      // Cloudflare's Live View draws the tab 1:1 and crops what doesn't fit.
      if (viewport) {
        this.liveViewport = viewport;
        await this.requiredPage().setViewportSize(viewport);
      }
      const liveView = await (
        await this.handoffCdp()
      ).send("Cloudflare.getLiveView", {
        ...(targetId ? { targetId } : {}),
        mode: "tab",
        expiresInMs: liveViewTtlMs,
      });
      return liveView.devtoolsFrontendUrl;
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  async handoffState(): Promise<HandoffState> {
    return this.activeHandoffId && this.context
      ? { active: true, handoffId: this.activeHandoffId }
      : { active: false };
  }

  async completeHandoff(): Promise<void> {
    this.activeHandoffId = undefined;
    this.releasePopups();
  }

  async trustedVerify(
    verification: TrustedVerification,
    expectedState: TrustedVerificationState,
  ): Promise<boolean> {
    if (this.topPageLeftOrigin) return false;
    return await trustedVerifyPage(
      this.requiredPage(),
      verification,
      expectedState,
    );
  }

  async signInState(
    verification: TrustedVerification,
    timeoutMs: number,
  ): Promise<SignInState> {
    if (this.topPageLeftOrigin) return "no_page";
    const seen = await trustedVerifyPageResult(
      this.requiredPage(),
      verification,
      "authenticated",
      { timeoutMs },
    );
    if (seen.verified) return "signed_in";
    if (seen.loggedOutVisible) return "signed_out";
    if (!seen.originMatches) return "no_page";
    const status = await this.requiredPage().evaluate(
      () =>
        (performance.getEntriesByType("navigation")[0] as { responseStatus?: number } | undefined)
          ?.responseStatus ?? 0,
    );
    return status >= 400 ? "no_page" : "unclear";
  }

  async closeContext(): Promise<void> {
    this.releasePopups();
    this.liveViewport = undefined;
    this.cdp = undefined;
    this.activeHandoffId = undefined;
    this.topPageLeftOrigin = false;
    this.page = undefined;
    if (this.context) {
      await this.context.close().catch(() => undefined);
      this.context = undefined;
    }
  }

  async closeRemote(sessionId?: string): Promise<RemoteCloseOutcome> {
    const target = sessionId ?? this.currentSessionId;
    if (
      target !== undefined &&
      (target !== this.currentSessionId || !this.browser)
    ) {
      if (!this.browser) await this.closeContext();
      const outcome = await this.closeRemoteById(target);
      if (!this.browser && target === this.currentSessionId) {
        this.currentSessionId = undefined;
        this.currentPolicyDigest = undefined;
      }
      return outcome;
    }
    const wasConnected = this.browser ? this.browser.isConnected() : false;
    await this.closeContext();
    if (this.browser) {
      await shutDownBrowser(this.browser);
      this.browser = undefined;
    }
    this.currentSessionId = undefined;
    this.currentPolicyDigest = undefined;
    if (target === undefined) return "closed";
    if (await this.remoteSessionIsActive(target)) return "pending";
    return wasConnected ? "closed" : "already_closed";
  }

  private async closeRemoteById(sessionId: string): Promise<RemoteCloseOutcome> {
    let target: Browser;
    try {
      target = await connect(this.endpoint, sessionId);
    } catch {
      return (await this.remoteSessionIsActive(sessionId))
        ? "pending"
        : "already_closed";
    }
    await shutDownBrowser(target);
    return (await this.remoteSessionIsActive(sessionId)) ? "pending" : "closed";
  }

  private async remoteSessionIsActive(sessionId: string): Promise<boolean> {
    try {
      const active = await sessions(this.endpoint);
      return active.some((session) => session.sessionId === sessionId);
    } catch {
      return true;
    }
  }
}
