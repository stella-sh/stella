"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { aiPageJob, aiPageJobs, aiPageSource } from "@stella/contracts/ai-page-jobs";
import { catalogApp } from "@stella/contracts/catalog-apps";
import { cleanAskText, isInstallGuideId } from "@stella/contracts/install-source";
import { isSharedViewSlug, SHARED_VIEW_PARAM } from "@stella/contracts/view-share";
import { showAfterDownload } from "@/components/after-download";
import { installCommand } from "@/lib/downloads";
import { detectPlatform, isPhonePlatform, type PhonePlatform, type Platform } from "@/lib/platform";
import { useLocalizeHref, useMessages } from "@/i18n/client";
import { localeFromSegment } from "@/i18n/config";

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

const linuxArm = (): boolean => typeof navigator !== "undefined" && /aarch64|arm64/i.test(navigator.userAgent);
const chromebook = (): boolean => typeof navigator !== "undefined" && /\bCrOS\b/.test(navigator.userAgent);

export const APP_STORE_URL = "https://apps.apple.com/us/app/stella-your-ai/id6761148311";
export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.fromyou.stella";
const DOWNLOAD_PAGE_PATH = "/download";

function useAriaLabels(): Record<"mac" | "windows" | "linux", string> {
  const d = useMessages("common").download;
  return { mac: d.downloadForMac, windows: d.downloadForWindows, linux: d.installForLinux };
}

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
const APP_PATH = /^\/apps\/([a-z0-9-]{1,100})\/?$/;

/** An App's own page counts as the guide `apps/<id>` for its downloads. */
const appPageGuide = (pathname: string | null): string | null => {
  const id = pathname ? APP_PATH.exec(pathname)?.[1] : undefined;
  return id && catalogApp(id) ? `apps/${id}` : null;
};

const AI_PATH = /^\/ai\/([a-z0-9-]{1,100})\/?$/;
const TOP_SEGMENT = /^\/([a-z0-9-]{1,40})(?:\/|$)/;

/**
 * Every other page names itself on its downloads, so an install can be tied to the page it came from:
 * `ai/<page>` for an /ai page, `site/home` for the home page and `site/<section>` for the rest
 * (`site/download`, `site/pricing`, `site/how` for the guide hubs…). Shaped like a guide id, so the
 * download route, install.sh and the app carry and record it the same way; no /how niche is named
 * `ai` or `site`, so it never reads as a guide.
 */
const pageSource = (pathname: string | null): string | null => {
  if (!pathname) return null;
  const first = pathname.split("/")[1];
  const bare =
    first && localeFromSegment(first) ? pathname.slice(first.length + 1) || "/" : pathname;
  if (bare === "/") return "site/home";
  const ai = AI_PATH.exec(bare)?.[1];
  if (ai) return `ai/${ai}`;
  const top = TOP_SEGMENT.exec(bare)?.[1];
  return top ? `site/${top}` : null;
};
const readGuideParam = (): string | null => {
  const from = new URLSearchParams(window.location.search).get("from")?.trim().toLowerCase();
  return isInstallGuideId(from) ? from : null;
};

export function usePageGuide(explicit?: string): string | undefined {
  const pathname = usePathname();
  const fromParam = useSyncExternalStore(subscribeNoop, readGuideParam, () => null);
  const job = useContext(PageJobContext);
  if (explicit) return explicit;
  if (job?.selected) return aiPageSource(job.page, job.selected);
  const match = pathname ? GUIDE_PATH.exec(pathname) : null;
  return match ? `${match[1]}/${match[2]}` : (appPageGuide(pathname) ?? fromParam ?? pageSource(pathname) ?? undefined);
}

const readAskParam = (): string | null => cleanAskText(new URLSearchParams(window.location.search).get("ask"));

/**
 * The job picked on an /ai topic page (contracts/ai-page-jobs.ts): its downloads then name `ai/<page>--<job>` and
 * carry the job's prompt as `ask`, so Stella's first chat offers that exact job, ready to send.
 */
const PageJobContext = createContext<{ page: string; selected: string | undefined; choose: (job: string | undefined) => void } | null>(null);

/** Wraps an /ai page whose topic lists jobs; every download inside carries the picked one. */
export function PageJobs({ page, children }: { page: string; children: ReactNode }) {
  const [selected, choose] = useState<string>();
  return <PageJobContext.Provider value={aiPageJobs(page).length ? { page, selected, choose } : null}>{children}</PageJobContext.Provider>;
}

/** The page's jobs as buttons: picking one (or picking it again to clear it) changes what the downloads carry. */
export function JobPicker({ className, label }: { className?: string; label: string }) {
  const job = useContext(PageJobContext);
  if (!job) return null;
  const { page, selected, choose } = job;
  return (
    <div className={className} role="group" aria-label={label}>
      <p>{label}</p>
      {aiPageJobs(page).map((entry) => (
        <button
          key={entry.id}
          type="button"
          title={entry.prompt}
          aria-pressed={selected === entry.id}
          onClick={() => {
            const next = selected === entry.id ? undefined : entry.id;
            choose(next);
            if (next) siteEvent("job", aiPageSource(page, next));
          }}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
}

export const FirstTask = createContext<{
  selected: string | undefined;
  choose: (task: string | undefined) => void;
} | null>(null);

export function DownloadTasks({ children }: { children: ReactNode }) {
  const [selected, choose] = useState<string>();
  const platform = usePlatform();
  const guide = usePageGuide();
  const ask = usePageAsk();
  const app = usePageApp();
  const share = usePageShare();
  const available = (platform === "mac" || platform === "windows") && guide?.startsWith("site/") && !ask && !app && !share;
  return <FirstTask.Provider value={available ? { selected, choose } : null}>{children}</FirstTask.Provider>;
}

export function usePageAsk(explicit?: string): string | undefined {
  const askParam = useSyncExternalStore(subscribeNoop, readAskParam, () => null);
  const task = useContext(FirstTask);
  const job = useContext(PageJobContext);
  return explicit || (job?.selected ? aiPageJob(job.page, job.selected)?.prompt : undefined) || askParam || task?.selected;
}

const SHARE_REF = /^[a-z0-9-]{1,40}$/;

const readShareParam = (): string | null => {
  const query = new URLSearchParams(window.location.search);
  const share = query.get(SHARED_VIEW_PARAM)?.trim();
  if (!isSharedViewSlug(share)) return null;
  const ref = query.get("ref")?.trim().toLowerCase();
  return ref && SHARE_REF.test(ref) ? `${share} ${ref}` : share;
};

/**
 * The shared View or App (stellashare.app "Open in Stella") the downloads carry, so Stella opens it at
 * first launch: its slug, then a space and the share link's `ref` when it had one.
 */
export function usePageShare(explicit?: string): string | undefined {
  const shareParam = useSyncExternalStore(subscribeNoop, readShareParam, () => null);
  return explicit ?? shareParam ?? undefined;
}

const shareParams = (share?: string): string[] => {
  const [slug, ref] = (share ?? "").split(" ");
  if (!isSharedViewSlug(slug)) return [];
  return [`${SHARED_VIEW_PARAM}=${encodeURIComponent(slug)}`, ...(ref && SHARE_REF.test(ref) ? [`ref=${ref}`] : [])];
};

/** The catalog App (contracts/catalog-apps.ts) a page's downloads open first, set by the page itself. */
const PageAppContext = createContext<string | null>(null);

/** Every download link inside carries `app=<id>`, when `app` is a listed App id. */
export function PageApp({ app, children }: { app?: string | null; children: ReactNode }) {
  return <PageAppContext.Provider value={catalogApp(app)?.id ?? null}>{children}</PageAppContext.Provider>;
}

const readAppParam = (): string | null =>
  catalogApp(new URLSearchParams(window.location.search).get("app")?.trim().toLowerCase())?.id ?? null;

/** The listed App this page's downloads are for: the explicit one, the page's own, or `?app=`. */
export function usePageApp(explicit?: string): string | undefined {
  const own = useContext(PageAppContext);
  const appParam = useSyncExternalStore(subscribeNoop, readAppParam, () => null);
  return catalogApp(explicit)?.id ?? own ?? appParam ?? undefined;
}

export function useDownloadHref(href: string, explicitGuide?: string): string {
  return withGuide(href, usePageGuide(explicitGuide), usePageAsk(), usePageApp(), usePageShare());
}

export function SendToComputer({ className, guide, ask, app, share }: { className?: string; guide?: string; ask?: string; app?: string; share?: string }) {
  const d = useMessages("common").download;
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const localize = useLocalizeHref();
  const downloadPath = withGuide(localize(DOWNLOAD_PAGE_PATH), usePageGuide(guide), usePageAsk(ask), usePageApp(app), usePageShare(share));

  async function send() {
    const url = `${window.location.origin}${downloadPath}`;
    siteEvent("send-link", guide);
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: d.shareTitle,
          text: d.shareText,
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
    <button
      type="button"
      className={["button button--quiet download-send", className].filter(Boolean).join(" ")}
      onClick={send}
      aria-label={d.sendLinkLabel}
    >
      {state === "copied" ? d.linkCopied : state === "failed" ? d.copyFailed : d.sendToComputer}
    </button>
  );
}

function GuideToComputer({ guide, ask, app, share }: { guide?: string; ask?: string; app?: string; share?: string }) {
  const d = useMessages("common").download;
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  // A page that names its own App sends itself (its downloads carry the App); an App that only came
  // in on the address (?app=) goes along on the download page's link.
  const own = useContext(PageAppContext);

  async function send() {
    const carry = ask || share || (app && app !== own);
    const url = `${window.location.origin}${carry ? withGuide(DOWNLOAD_PAGE_PATH, guide, ask, app, share) : window.location.pathname}`;
    if (typeof navigator.share === "function") {
      siteEvent("send-link", guide);
      try {
        await navigator.share({ title: document.title, text: d.shareThisText, url });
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
    <div className="download-pair download-pair--one">
      <button type="button" className="button button--primary button--download" onClick={send} data-guide={guide}>
        {state === "copied" ? d.linkCopied : state === "failed" ? d.copyFailed : d.sendToMyComputer}
      </button>
    </div>
  );
}

export const withGuide = (url: string, guide?: string, ask?: string, app?: string, share?: string): string => {
  const params = [
    ...(guide ? [`from=${encodeURIComponent(guide)}`] : []),
    ...(catalogApp(app) ? [`app=${encodeURIComponent(app!)}`] : []),
    ...shareParams(share),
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
  app,
  share,
}: {
  guide?: string;
  ask?: string;
  app?: string;
  share?: string;
}) {
  const d = useMessages("common").download;
  const [copied, setCopied] = useState(false);
  const command = installCommand(guide, app);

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
      {/* A .deb install can't hand Stella the App to open first, so a download for an App leaves it out. */}
      {app ? null : (
        <a
          className="download-menu__option"
          href={withGuide(deb, guide, ask, app, share)}
        >
          <strong>{d.debTitle}</strong>
          <span>{d.debBody}</span>
        </a>
      )}

      <div className="download-menu__install">
        <strong>{d.oneLineTitle}</strong>
        <span>{d.oneLineBody}</span>
        <code data-testid="linux-install-command">{command}</code>
        <button
          type="button"
          className="button button--compact"
          onClick={copyCommand}
          aria-label={d.copyCommandLabel}
        >
          {copied ? d.copied : d.copy}
        </button>
      </div>

      <a
        className="download-menu__option"
        href={withGuide(DOWNLOADS.linux, guide, ask, app, share)}
      >
        <strong>{d.launcherX64}</strong>
        <span>{d.launcherBody}</span>
      </a>
      <a
        className="download-menu__option"
        href={withGuide(DOWNLOADS.linuxArm64, guide, ask, app, share)}
      >
        <strong>{d.launcherArm64}</strong>
        <span>{d.launcherBody}</span>
      </a>
    </>
  );
}

function LinuxMenu({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const d = useMessages("common").download;
  const ariaLabels = useAriaLabels();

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
        {d.installStella}
        <LinuxIcon size={18} />
      </summary>
      {children}
    </details>
  );
}

export function PhoneStoreLink({ platform }: { platform: PhonePlatform }) {
  const ios = platform === "ios";
  const d = useMessages("common").download;
  return (
    <a
      className="button button--primary button--download"
      href={ios ? APP_STORE_URL : PLAY_STORE_URL}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => siteEvent(ios ? "app-store" : "play-store")}
      aria-label={ios ? d.getOnAppStore : d.getOnGooglePlay}
    >
      {d.getTheApp}
      {ios ? <AppleIcon size={18} /> : <PlayIcon size={18} />}
    </a>
  );
}

export function DownloadButton({
  guide: explicitGuide,
  desktopOnly = false,
  ask: explicitAsk,
  app: explicitApp,
}: { guide?: string; desktopOnly?: boolean; ask?: string; app?: string } = {}) {
  const platform = usePlatform();
  const guide = usePageGuide(explicitGuide);
  const ask = usePageAsk(explicitAsk);
  const app = usePageApp(explicitApp);
  const share = usePageShare();
  const carried = { ...(guide ? { guide } : {}), ...(ask ? { ask } : {}), ...(app ? { app } : {}), ...(share ? { share } : {}) };
  const d = useMessages("common").download;
  const ariaLabels = useAriaLabels();
  const localize = useLocalizeHref();

  if (isPhonePlatform(platform)) {
    if (explicitGuide || desktopOnly) return <GuideToComputer {...carried} />;
    return (
      <div className="download-pair">
        <PhoneStoreLink platform={platform} />
        <SendToComputer {...carried} />
      </div>
    );
  }

  if (platform === "unknown") {
    return (
      <a className="button button--primary button--download" href={withGuide(localize(DOWNLOAD_PAGE_PATH), guide, ask, app, share)}>
        {d.downloadStella}
      </a>
    );
  }

  if (platform === "linux" && chromebook()) {
    if (explicitGuide || desktopOnly) return <GuideToComputer {...carried} />;
    return (
      <div className="download-pair">
        <Link className="button button--primary button--download" href="/chat" prefetch={false}>
          {d.openInChrome}
        </Link>
        <SendToComputer {...carried} />
      </div>
    );
  }

  if (platform === "linux") {
    return (
      <LinuxMenu>
        <div className="download-menu__options">
          <LinuxInstallOptions {...carried} />
        </div>
      </LinuxMenu>
    );
  }

  const url = withGuide(DOWNLOADS[platform], guide, ask, app, share);
  const PlatformIcon = platform === "windows" ? WindowsIcon : AppleIcon;

  return (
    <a
      className="button button--primary button--download"
      href={url}
      onClick={() => showAfterDownload(platform, url)}
      aria-label={ariaLabels[platform]}
      title={ariaLabels[platform]}
    >
      {d.downloadStella}
      <PlatformIcon size={18} />
    </a>
  );
}

/**
 * The line beside a download button: Stella is free, and the computer app needs no account or AI plan.
 * Where the main button is the phone app (which needs an account), it says the computer app is the one.
 */
export function FreeNote({ guide, desktopOnly = false, className }: { guide?: string; desktopOnly?: boolean; className?: string }) {
  const platform = usePlatform();
  const d = useMessages("common").download;
  const phoneApp = !guide && !desktopOnly && (isPhonePlatform(platform) || (platform === "linux" && chromebook()));
  return <span className={["free-note", className].filter(Boolean).join(" ")}>{phoneApp ? d.freeNoteComputer : d.freeNote}</span>;
}

export function HeroAlso({ href, children }: { href: string; children: ReactNode }) {
  const localize = useLocalizeHref();
  return (
    <a className="button button--quiet hero-also" href={localize(href)}>
      {children}
    </a>
  );
}
