import type { LiveViewViewport } from "./protocol.js";

export type SafeElement = Readonly<{
  ref: string;
  role: string;
  name: string;
  selector?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  sensitive?: boolean;
}>;

export type SafeObservation = Readonly<{
  url: string;
  title: string;
  text: string;
  elements: readonly SafeElement[];
  blockedOrigins?: readonly string[];
}>;

export type SafeScreenshot = Readonly<{
  mimeType: "image/jpeg";
  data: string;
  width: number;
  height: number;
}>;

export type ScreenshotRequest = Readonly<{ fullPage: boolean }>;

export type BrowserCookie = Readonly<{
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}>;

export type NetworkEntry = Readonly<{
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  ok?: boolean;
  failure?: string;
  bodyAvailable?: boolean;
}>;

export type ScrollRequest = Readonly<{
  direction: "up" | "down" | "left" | "right";
  amount: number;
  selector?: string;
}>;

export type SafeTab = Readonly<{
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}>;

export type BrowserHandoff = Readonly<{
  handoffId: string;
  targetId: string;
}>;

export type HandoffState = Readonly<{
  active: boolean;
  handoffId?: string;
}>;

export type TrustedVerification = Readonly<{
  expectedOrigin: string;
  authenticatedSelector: string;
  loggedOutSelector: string;
  resumeUrl: string;
}>;

export type TrustedVerificationState = "authenticated" | "logged_out";

export type SignInState = "signed_in" | "signed_out" | "no_page" | "unclear";

export type RemoteCloseOutcome = "closed" | "already_closed" | "pending";

export type BrowserStorageCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
};

export type BrowserStorageOrigin = {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
  indexedDB?: unknown[];
};

export type BrowserStorageSnapshot = {
  cookies: BrowserStorageCookie[];
  origins: BrowserStorageOrigin[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStorageCookie = (value: unknown): value is BrowserStorageCookie =>
  isRecord(value) &&
  typeof value.name === "string" &&
  typeof value.value === "string" &&
  typeof value.domain === "string" &&
  typeof value.path === "string" &&
  typeof value.expires === "number" &&
  typeof value.httpOnly === "boolean" &&
  typeof value.secure === "boolean" &&
  (value.sameSite === "Strict" || value.sameSite === "Lax" || value.sameSite === "None");

const isStorageOrigin = (value: unknown): value is BrowserStorageOrigin =>
  isRecord(value) &&
  typeof value.origin === "string" &&
  Array.isArray(value.localStorage) &&
  value.localStorage.every(
    (entry) => isRecord(entry) && typeof entry.name === "string" && typeof entry.value === "string",
  ) &&
  (value.indexedDB === undefined || Array.isArray(value.indexedDB));

export const isBrowserStorageSnapshot = (
  value: unknown,
): value is BrowserStorageSnapshot =>
  isRecord(value) &&
  Array.isArray(value.cookies) &&
  value.cookies.every(isStorageCookie) &&
  Array.isArray(value.origins) &&
  value.origins.every(isStorageOrigin);

export type BrowserStorageCapture = Readonly<{
  storageState: BrowserStorageSnapshot;
  captured: "everything" | "cookies_and_local_storage" | "cookies";
}>;

export interface BrowserBackend {
  readonly restoredPartly?: boolean;
  ensure(args: {
    sessionId?: string;
    storageState?: BrowserStorageSnapshot;
    loadStorageState?: () => Promise<BrowserStorageSnapshot | undefined>;
    allowedOrigins: readonly string[];
    signInOrigin?: string;
    beforeAcquire?: () => Promise<void>;
    onSessionAcquired: (sessionId: string, policyDigest: string) => void;
  }): Promise<void>;
  reattach(
    sessionId: string,
    policyDigest?: string,
  ): Promise<"attached" | "absent" | "unavailable">;
  sessionId(): string | undefined;
  policyDigest(): string | undefined;
  pageUrl(): string | undefined;
  navigate(url: string): Promise<SafeObservation>;
  observe(): Promise<SafeObservation>;
  history(direction: "back" | "forward" | "reload"): Promise<SafeObservation>;
  hover(selector: string): Promise<void>;
  scroll(request: ScrollRequest): Promise<void>;
  setChecked(selector: string, checked: boolean): Promise<void>;
  text(selector: string): Promise<string>;
  screenshot(request: ScreenshotRequest): Promise<SafeScreenshot>;
  evaluate(script: string, arg: unknown): Promise<unknown>;
  cookies(urls?: readonly string[]): Promise<readonly BrowserCookie[]>;
  setCookies(cookies: readonly BrowserCookie[]): Promise<void>;
  clearCookies(): Promise<void>;
  requests(limit: number): Promise<readonly NetworkEntry[]>;
  responseBody(
    url: string,
  ): Promise<Readonly<{ url: string; status: number; body: string }>>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  press(selector: string, key: string): Promise<void>;
  select(selector: string, value: string): Promise<void>;
  wait(selector: string, timeoutMs: number): Promise<void>;
  tabs(): Promise<readonly SafeTab[]>;
  focusTab(tabId: string): Promise<void>;
  storageState(): Promise<BrowserStorageCapture>;
  verifyImportedStorageState(args: {
    storageState: BrowserStorageSnapshot;
    verification: TrustedVerification;
  }): Promise<void>;
  startHandoff(args: {
    expectedOrigin: string;
    resumeUrl: string;
  }): Promise<BrowserHandoff>;
  renewLiveView(
    liveViewTtlMs: number,
    targetId?: string,
    viewport?: LiveViewViewport,
  ): Promise<string>;
  handoffState(): Promise<HandoffState>;
  completeHandoff(): Promise<void>;
  trustedVerify(
    verification: TrustedVerification,
    expectedState: TrustedVerificationState,
  ): Promise<boolean>;
  signInState(verification: TrustedVerification, timeoutMs: number): Promise<SignInState>;
  closeContext(): Promise<void>;
  closeRemote(sessionId?: string): Promise<RemoteCloseOutcome>;
}
