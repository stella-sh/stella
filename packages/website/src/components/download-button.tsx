"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cleanAskText, isInstallGuideId } from "@stella/contracts/install-source";
import { installCommand } from "@/lib/downloads";
import { detectPlatform, isPhonePlatform, type PhonePlatform, type Platform } from "@/lib/platform";

function AppleIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
    >
      <path d="M16.365 12.86c-.023-2.36 1.93-3.49 2.018-3.546-1.099-1.606-2.81-1.826-3.42-1.852-1.456-.148-2.84.86-3.58.86-.74 0-1.881-.838-3.094-.815-1.59.024-3.057.926-3.874 2.351-1.652 2.863-.422 7.094 1.188 9.418.787 1.138 1.724 2.418 2.954 2.373 1.187-.048 1.636-.768 3.07-.768 1.434 0 1.84.768 3.094.744 1.28-.024 2.09-1.16 2.872-2.303.906-1.32 1.279-2.6 1.301-2.667-.029-.013-2.495-.957-2.529-3.795zM14.07 5.638c.655-.793 1.097-1.895.976-2.99-.944.038-2.085.628-2.762 1.42-.607.7-1.139 1.82-.995 2.894 1.052.082 2.126-.534 2.781-1.324z" />
    </svg>
  );
}

function WindowsIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
    >
      <path d="M3 5.4 11.2 4.3v7.4H3V5.4zm0 13.2v-6.3h8.2v7.4L3 18.6zm9.2-14.4L21 3v8.7h-8.8V4.2zm0 16.8v-8.4H21V21l-8.8-1.2z" />
    </svg>
  );
}

function LinuxIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
    >
      <path d="M12 2c-1.9 0-3.2 1.6-3.2 3.9 0 1.2.3 2.2.3 3.1 0 .9-.6 1.6-1.4 2.7-.9 1.2-2 2.6-2 4.6 0 .5.1.9.3 1.2-.3.3-.5.7-.5 1.2 0 .8.6 1.3 1.4 1.6.8.3 1.8.4 2.7.9.8.5 1.6.9 2.4.9s1.6-.4 2.4-.9c.9-.5 1.9-.6 2.7-.9.8-.3 1.4-.8 1.4-1.6 0-.5-.2-.9-.5-1.2.2-.3.3-.7.3-1.2 0-2-1.1-3.4-2-4.6-.8-1.1-1.4-1.8-1.4-2.7 0-.9.3-1.9.3-3.1C15.2 3.6 13.9 2 12 2zm-1.5 4c.4 0 .7.4.7.9s-.3.9-.7.9-.7-.4-.7-.9.3-.9.7-.9zm3 0c.4 0 .7.4.7.9s-.3.9-.7.9-.7-.4-.7-.9.3-.9.7-.9zM12 9.2c.9 0 1.9.5 1.9 1 0 .3-.4.5-.9.8-.4.2-.7.5-1 .5s-.6-.3-1-.5c-.5-.3-.9-.5-.9-.8 0-.5 1-1 1.9-1z" />
    </svg>
  );
}

function PlayIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
    >
      <path d="M6 3.6v16.8c0 .8.9 1.3 1.6.9l13.3-8.4c.6-.4.6-1.3 0-1.7L7.6 2.8C6.9 2.3 6 2.8 6 3.6z" />
    </svg>
  );
}

const DOWNLOADS = {
  mac: "/download/mac",
  windows: "/download/windows",
  linux: "/download/linux",
  linuxArm64: "/download/linux-arm64",
  linuxDeb: "/download/linux-deb",
  linuxDebArm64: "/download/linux-deb-arm64",
} as const;

/** Whether this Linux browser runs on arm64; its user agent says so (`Linux aarch64`). */
const linuxArm = (): boolean => typeof navigator !== "undefined" && /aarch64|arm64/i.test(navigator.userAgent);
// A Chromebook gets the web app and the send-to-computer handoff: the desktop app installs on
// ChromeOS's Linux environment (Debian 12) but isn't proven there (its graphics are virtualized).
const chromebook = (): boolean => typeof navigator !== "undefined" && /\bCrOS\b/.test(navigator.userAgent);

export const APP_STORE_URL = "https://apps.apple.com/us/app/stella-your-ai/id6761148311";
export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.fromyou.stella";
const DOWNLOAD_PAGE_PATH = "/download";

const ariaLabels: Record<"mac" | "windows" | "linux", string> = {
  mac: "Download for Mac",
  windows: "Download for Windows",
  linux: "Install Stella for Linux",
};

function subscribeNoop() {
  return () => {};
}

export function usePlatform(): Platform {
  return useSyncExternalStore<Platform>(
    subscribeNoop,
    detectPlatform,
    () => "unknown",
  );
}

/**
 * One anonymous count of a visitor's choice that leaves no request of its own on stella.sh (a store
 * link, sending the link to a computer). The worker records it beside installer clicks.
 */
export function siteEvent(event: string, guide?: string) {
  try {
    navigator.sendBeacon?.(
      "/api/site-event",
      JSON.stringify({ event, page: window.location.pathname, ...(guide ? { guide } : {}) }),
    );
  } catch {
  }
}

const GUIDE_PATH = /^\/how\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,100})\/?$/;

const readGuideParam = (): string | null => {
  const from = new URLSearchParams(window.location.search).get("from")?.trim().toLowerCase();
  return isInstallGuideId(from) ? from : null;
};

/**
 * The stella.sh guide (`niche/slug`) this page belongs to: the /how guide it is, or the guide a
 * visitor arrived from (`?from=`, carried to /download), so every download link on it carries it.
 */
export function usePageGuide(explicit?: string): string | undefined {
  const pathname = usePathname();
  const fromParam = useSyncExternalStore(subscribeNoop, readGuideParam, () => null);
  if (explicit) return explicit;
  const match = pathname ? GUIDE_PATH.exec(pathname) : null;
  return match ? `${match[1]}/${match[2]}` : (fromParam ?? undefined);
}

const readAskParam = (): string | null => cleanAskText(new URLSearchParams(window.location.search).get("ask"));

/**
 * What a visitor asked for in the Ask Stella chat, when this page carries it (`?ask=`: the
 * /download link a phone sent to its computer), so the downloads on it carry it on to the app.
 */
export function usePageAsk(explicit?: string): string | undefined {
  const askParam = useSyncExternalStore(subscribeNoop, readAskParam, () => null);
  return explicit || askParam || undefined;
}

/** A download link (`/download…`) that carries the page's guide and Ask Stella request. */
export function useDownloadHref(href: string, explicitGuide?: string): string {
  return withGuide(href, usePageGuide(explicitGuide), usePageAsk());
}

export function SendToComputer({ className, guide, ask }: { className?: string; guide?: string; ask?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const downloadPath = withGuide(DOWNLOAD_PAGE_PATH, usePageGuide(guide), usePageAsk(ask));

  async function send() {
    const url = `${window.location.origin}${downloadPath}`;
    siteEvent("send-link", guide);
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: "Stella for your computer",
          text: "Download Stella on your computer:",
          url,
        });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 2500);
  }

  return (
    <p className={["download-handoff", className].filter(Boolean).join(" ")}>
      <span>
        For your computer: <strong>stella.sh/download</strong>
      </span>
      <button type="button" className="download-handoff__send" onClick={send}>
        {state === "copied" ? "Link copied" : state === "failed" ? "Copy failed" : "Send link"}
      </button>
    </p>
  );
}

/**
 * A /how guide (or a desktop-only /ai page) read on a phone: the task runs on a computer, so it says
 * so plainly and sends this page to the visitor's computer through the phone's share sheet (mail or
 * message it to yourself), or copies the link where there is no share sheet. No phone-app offer
 * here: the phone app can't do a PC task.
 */
function GuideToComputer({ guide, ask }: { guide?: string; ask?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  async function send() {
    // An Ask Stella request goes as the /download page that carries it on to the app.
    const url = `${window.location.origin}${ask ? withGuide(DOWNLOAD_PAGE_PATH, guide, ask) : window.location.pathname}`;
    if (typeof navigator.share === "function") {
      siteEvent("send-link", guide);
      try {
        await navigator.share({ title: document.title, text: "Open this on my computer:", url });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    siteEvent("copy-link", guide);
    try {
      await navigator.clipboard.writeText(url);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 2500);
  }

  return (
    <>
      <p className="guide-handoff">Stella does this on a Windows, Mac or Linux computer.</p>
      <button type="button" className="button button--primary button--download" onClick={send} data-guide={guide}>
        {state === "copied" ? "Link copied" : state === "failed" ? "Copy failed" : "Send to my computer"}
      </button>
    </>
  );
}

/**
 * A download link that carries the stella.sh guide the visitor came from (`niche/slug`) and, from
 * the Ask Stella chat, what they asked for (`ask`): the browser records the URL on the download and
 * the app's first run reads both back from it.
 */
export const withGuide = (url: string, guide?: string, ask?: string): string => {
  const params = [
    ...(guide ? [`from=${encodeURIComponent(guide)}`] : []),
    ...(ask ? [`ask=${encodeURIComponent(ask)}`] : []),
  ];
  if (params.length === 0) return url;
  const hash = url.indexOf("#");
  const [path, fragment] = hash === -1 ? [url, ""] : [url.slice(0, hash), url.slice(hash)];
  return `${path}${path.includes("?") ? "&" : "?"}${params.join("&")}${fragment}`;
};

export function LinuxInstallOptions({
  guide,
  ask,
}: {
  guide?: string;
  ask?: string;
}) {
  const [copied, setCopied] = useState(false);
  const command = installCommand(guide);

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
    }
  }

  const deb = linuxArm() ? DOWNLOADS.linuxDebArm64 : DOWNLOADS.linuxDeb;
  return (
    <>
      <a
        className="download-menu__option"
        href={deb}
      >
        <strong>Ubuntu, Debian, Mint</strong>
        <span>Open the download to install it in App Center</span>
      </a>

      <div className="download-menu__install">
        <strong>One-line install</strong>
        <span>Installs the launcher and adds Stella to your app menu.</span>
        <code data-testid="linux-install-command">{command}</code>
        <button
          type="button"
          className="button button--compact"
          onClick={copyCommand}
          aria-label="Copy the Stella install command"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      <a
        className="download-menu__option"
        href={withGuide(DOWNLOADS.linux, guide, ask)}
      >
        <strong>Launcher (x64)</strong>
        <span>Direct download — you run chmod +x yourself</span>
      </a>
      <a
        className="download-menu__option"
        href={withGuide(DOWNLOADS.linuxArm64, guide, ask)}
      >
        <strong>Launcher (arm64)</strong>
        <span>Direct download — you run chmod +x yourself</span>
      </a>
    </>
  );
}

/**
 * The Linux "Install Stella" menu: a `<details>` that also closes on Escape (focus returns to the
 * button) and on a press anywhere outside it, as a menu should.
 */
function LinuxMenu({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const details = ref.current;
    if (!details) return;
    const close = (focusSummary: boolean) => {
      details.open = false;
      if (focusSummary) details.querySelector("summary")?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !details.contains(event.target)) close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !details.contains(event.target)) close(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open]);

  return (
    <details ref={ref} className="download-menu" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="button button--primary button--download" aria-label={ariaLabels.linux} title={ariaLabels.linux}>
        Install Stella
        <LinuxIcon size={18} />
      </summary>
      {children}
    </details>
  );
}

export function PhoneStoreLink({ platform }: { platform: PhonePlatform }) {
  const ios = platform === "ios";
  return (
    <a
      className="button button--primary button--download"
      href={ios ? APP_STORE_URL : PLAY_STORE_URL}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => siteEvent(ios ? "app-store" : "play-store")}
      aria-label={ios ? "Get Stella on the App Store" : "Get Stella on Google Play"}
    >
      Get the app
      {ios ? <AppleIcon size={18} /> : <PlayIcon size={18} />}
    </a>
  );
}

/**
 * `guide`: the /how guide this button sits on, carried into the download (see /download/[platform]).
 * `desktopOnly`: the page's task needs a computer, so phones get the send-to-computer handoff
 * instead of the phone app.
 * `ask`: what the visitor asked for in the Ask Stella chat, carried into the download.
 */
export function DownloadButton({
  guide: explicitGuide,
  desktopOnly = false,
  ask: explicitAsk,
}: { guide?: string; desktopOnly?: boolean; ask?: string } = {}) {
  const platform = usePlatform();
  const guide = usePageGuide(explicitGuide);
  const ask = usePageAsk(explicitAsk);

  if (isPhonePlatform(platform)) {
    if (explicitGuide || desktopOnly) return <GuideToComputer {...(guide ? { guide } : {})} {...(ask ? { ask } : {})} />;
    return (
      <>
        <PhoneStoreLink platform={platform} />
        <SendToComputer {...(guide ? { guide } : {})} {...(ask ? { ask } : {})} />
      </>
    );
  }

  if (platform === "unknown") {
    return (
      <a className="button button--primary button--download" href={withGuide(DOWNLOAD_PAGE_PATH, guide, ask)}>
        Download Stella
      </a>
    );
  }

  if (platform === "linux" && chromebook()) {
    if (explicitGuide || desktopOnly) return <GuideToComputer {...(guide ? { guide } : {})} {...(ask ? { ask } : {})} />;
    return (
      <>
        <a className="button button--primary button--download" href="/chat">
          Open Stella in Chrome
        </a>
        <SendToComputer {...(guide ? { guide } : {})} {...(ask ? { ask } : {})} />
      </>
    );
  }

  if (platform === "linux") {
    return (
      <LinuxMenu>
        <div className="download-menu__options">
          <LinuxInstallOptions
            {...(guide ? { guide } : {})}
            {...(ask ? { ask } : {})}
          />
        </div>
      </LinuxMenu>
    );
  }

  const url = withGuide(DOWNLOADS[platform], guide, ask);
  const PlatformIcon = platform === "windows" ? WindowsIcon : AppleIcon;

  return (
    <a
      className="button button--primary button--download"
      href={url}
      aria-label={ariaLabels[platform]}
      title={ariaLabels[platform]}
    >
      Download Stella
      <PlatformIcon size={18} />
    </a>
  );
}
