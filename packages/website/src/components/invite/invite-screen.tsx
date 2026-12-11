"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowUpRight, Users } from "lucide-react";
import type { SocialPublicInvite, SocialPublicInviteFrom } from "@stella/contracts/backend/social";
import { showAfterDownload } from "@/components/after-download";
import { PhoneStoreLink, siteEvent, usePageGuide, usePlatform, withGuide } from "@/components/download-button";
import l from "@/components/landing/landing.module.css";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingHeader } from "@/components/landing/landing-header";
import { StellaMark } from "@/components/stella-mark";
import { useLocale, useLocalizeHref, useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import { SESSION_TOKEN_KEY } from "@/lib/desktop-bridge-auth";
import { installCommand } from "@/lib/downloads";
import { hueOf, initialsOf, memberCountText } from "@/lib/invite-text";
import { isPhonePlatform, type Platform } from "@/lib/platform";
import s from "./invite-screen.module.css";

type Lookup = Extract<SocialPublicInvite, { status: "ok" }> | { status: "invalid" } | { status: "busy"; retryAfterSec: number };
type Shown = Extract<Lookup, { status: "ok" }>;
type Kind = Shown["kind"];
type DesktopOs = "windows" | "mac" | "linux";

const DESKTOP_SCHEME = process.env.NEXT_PUBLIC_STELLA_DESKTOP_SCHEME?.trim() || "stella";
const SCHEME_GRACE_MS = 1500;
const DESKTOP_ORDER: DesktopOs[] = ["windows", "mac", "linux"];
/** Under "Other systems" the system's own name is the whole link, the same in every language. */
const OS_NAME: Record<DesktopOs, string> = { windows: "Windows", mac: "Mac", linux: "Linux" };
/**
 * The title is a name people chose, in whatever script they wrote it. Tracking follows that
 * script, not the page's language: a Latin name keeps the display face's tight setting on a
 * Japanese or Arabic page, and a name in another script gets the looser one on any page.
 */
const LATIN_ONLY = /^[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]+$/u;

const noop = () => () => {};

const readSignedInOnWeb = (): boolean => {
  try {
    return (
      window.localStorage.getItem("stella_auth_identity_intent") === "connected" &&
      Boolean(window.localStorage.getItem(SESSION_TOKEN_KEY)?.trim())
    );
  } catch {
    return false;
  }
};

const subscribeDark = (change: () => void) => {
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
};
const readDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;

function Face({ name, seed, src, square, className }: { name: string; seed: string; src: string | null; square?: boolean; className?: string }) {
  const [broken, setBroken] = useState(false);
  const shape = [s.face, square ? s.square : null, className].filter(Boolean).join(" ");
  if (src && !broken) {
    // eslint-disable-next-line @next/next/no-img-element -- a remote profile picture, shown as sent
    return <img className={shape} src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  const text = square ? initialsOf(name).slice(0, 1) : initialsOf(name);
  return (
    <span className={shape} style={{ backgroundColor: hueOf(seed) }} aria-hidden="true">
      {text}
    </span>
  );
}

function GroupFace({ src }: { src: string | null }) {
  const [broken, setBroken] = useState(false);
  if (src && !broken) {
    // eslint-disable-next-line @next/next/no-img-element -- a remote group picture, shown as sent
    return <img className={s.face} src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  return (
    <span className={`${s.face} ${s.groupFace}`} aria-hidden="true">
      <Users strokeWidth={1.8} />
    </span>
  );
}

function Art({ invite }: { invite: Shown }) {
  const from = invite.from;
  const inviter = <Face name={from.name} seed={from.handle} src={from.pictureUrl} />;
  if (invite.kind === "friend") return <div className={s.art}>{inviter}</div>;
  return (
    <div className={s.art}>
      {invite.kind === "team" ? (
        <Face name={invite.team.name} seed={invite.team.name} src={invite.team.pictureUrl} square />
      ) : (
        <GroupFace src={invite.group.pictureUrl} />
      )}
      <span className={s.badge}>{inviter}</span>
    </div>
  );
}

function Inviter({ from, template, showHandle }: { from: SocialPublicInviteFrom; template: string; showHandle: boolean }) {
  return (
    <p className={s.body}>
      {rich(template, {
        b: (chunks, key) => (
          <span key={key}>
            <b>
              <bdi>{chunks}</bdi>
            </b>
            {showHandle ? (
              <>
                {" "}
                <bdi className={s.handle}>@{from.handle}</bdi>
              </>
            ) : null}
          </span>
        ),
      }, { name: from.name })}
    </p>
  );
}

function CopyLink({ code }: { code: string }) {
  const t = useMessages("invite").missing;
  const d = useMessages("common").download;
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    siteEvent("copy-link");
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/i/${code}`);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 2500);
  };
  return (
    <button type="button" className="button button--quiet" onClick={() => void copy()}>
      {state === "copied" ? d.linkCopied : state === "failed" ? d.copyFailed : t.copyLink}
    </button>
  );
}

function Terminal({ code }: { code: string }) {
  const t = useMessages("invite").missing;
  const d = useMessages("common").download;
  const [copied, setCopied] = useState(false);
  const command = installCommand(usePageGuide(), null, code);
  return (
    <div className={s.terminal}>
      <span className={s.terminalLabel}>{t.terminal}</span>
      <div className={s.command}>
        <code>{command}</code>
        <button
          type="button"
          className={s.copy}
          aria-label={d.copyCommandLabel}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(command);
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            } catch {
            }
          }}
        >
          {copied ? d.copied : d.copy}
        </button>
      </div>
    </div>
  );
}

const desktopOs = (platform: Platform): DesktopOs => (platform === "mac" || platform === "linux" ? platform : "windows");

function useDownloadFor(code: string, kind: Kind) {
  const guide = usePageGuide();
  return (os: DesktopOs) => {
    const path =
      os === "linux" ? (typeof navigator !== "undefined" && /aarch64|arm64/i.test(navigator.userAgent) ? "/download/linux-arm64" : "/download/linux") : `/download/${os}`;
    const base = withGuide(path, guide);
    return `${base}${base.includes("?") ? "&" : "?"}invite=${code}&kind=${kind}`;
  };
}

function GetStella({ code, kind, platform }: { code: string; kind: Kind; platform: Platform }) {
  const t = useMessages("invite").missing;
  const d = useMessages("common").download;
  const hrefFor = useDownloadFor(code, kind);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, []);
  if (isPhonePlatform(platform)) {
    return (
      <div ref={ref} className={s.panel} role="region" aria-label={t.title}>
        <h2 className={s.panelTitle}>{t.title}</h2>
        <p className={s.panelBody}>{t.phone}</p>
        <div className={s.buttons}>
          <PhoneStoreLink platform={platform} />
          <CopyLink code={code} />
        </div>
      </div>
    );
  }
  const primary = desktopOs(platform);
  const label: Record<DesktopOs, string> = { windows: d.downloadForWindows, mac: d.downloadForMac, linux: d.installForLinux };
  const link = (os: DesktopOs, className: string, text: string) => {
    const href = hrefFor(os);
    return (
      <a
        key={os}
        className={className}
        href={href}
        onClick={os === "linux" ? undefined : () => showAfterDownload(os, href)}
      >
        {text}
      </a>
    );
  };
  return (
    <div ref={ref} className={s.panel} role="region" aria-label={t.title}>
      <h2 className={s.panelTitle}>{t.title}</h2>
      <p className={s.panelBody}>{t.desktop}</p>
      {link(primary, "button button--download", label[primary])}
      {primary === "linux" ? <Terminal code={code} /> : null}
      <p className={s.others}>
        <span>{t.otherSystems}</span>
        {DESKTOP_ORDER.filter((os) => os !== primary).map((os) => link(os, s.otherLink, OS_NAME[os]))}
      </p>
    </div>
  );
}

function Actions({ code, kind }: { code: string; kind: Kind }) {
  const t = useMessages("invite");
  const platform = usePlatform();
  const phone = isPhonePlatform(platform);
  const signedIn = useSyncExternalStore(noop, readSignedInOnWeb, () => false);
  const [missing, setMissing] = useState(false);
  const pending = useRef<(() => void) | null>(null);

  useEffect(() => () => pending.current?.(), []);

  const open = () => {
    siteEvent(`invite/open-app:${kind}`);
    pending.current?.();
    let left = false;
    const leave = () => {
      left = true;
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") left = true;
    };
    window.addEventListener("blur", leave);
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hidden);
    const timer = window.setTimeout(() => {
      stop();
      if (!left && document.visibilityState === "visible") setMissing(true);
    }, SCHEME_GRACE_MS);
    const stop = () => {
      window.clearTimeout(timer);
      window.removeEventListener("blur", leave);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hidden);
      pending.current = null;
    };
    pending.current = stop;
  };

  return (
    <div className={s.actions}>
      <div className={s.buttons}>
        <a className="button button--download" href={`${DESKTOP_SCHEME}://invite/${code}`} onClick={open}>
          {t.open}
          <ArrowUpRight size={18} strokeWidth={2.2} />
        </a>
        {signedIn ? (
          <a className="button button--quiet" href={`/chat#invite=${code}`}>
            {t.browser}
          </a>
        ) : null}
      </div>
      {missing ? (
        <GetStella code={code} kind={kind} platform={platform} />
      ) : (
        <p className={s.noApp}>
          {rich(phone ? t.noAppPhone : t.noApp, {
            link: (chunks, key) => (
              <button key={key} type="button" className={s.inline} onClick={() => setMissing(true)}>
                {chunks}
              </button>
            ),
          })}
        </p>
      )}
    </div>
  );
}

function ShownInvite({ code, invite }: { code: string; invite: Shown }) {
  const t = useMessages("invite");
  const locale = useLocale();
  const title =
    invite.kind === "friend" ? invite.from.name : invite.kind === "team" ? invite.team.name : invite.group.title || t.untitledGroup;
  const sub =
    invite.kind === "friend"
      ? `@${invite.from.handle}`
      : memberCountText(t, locale, invite.kind === "team" ? invite.team.memberCount : invite.group.memberCount);
  const template = invite.kind === "friend" ? t.friendBody : invite.kind === "team" ? t.teamBody : t.groupBody;
  return (
    <>
      <Art invite={invite} />
      <h1 className={s.title} dir="auto" data-script={LATIN_ONLY.test(title) ? "latin" : "other"}>
        {title}
      </h1>
      <p className={s.sub} dir={invite.kind === "friend" ? "ltr" : undefined}>
        {sub}
      </p>
      <Inviter from={invite.from} template={template} showHandle={invite.kind !== "friend"} />
      <Actions code={code} kind={invite.kind} />
    </>
  );
}

function Notice({ title, body, children }: { title: string; body: string; children: ReactNode }) {
  return (
    <>
      <div className={s.art}>
        <StellaMark size={120} className={s.mark} />
      </div>
      <h1 className={`${s.title} ${s.noticeTitle}`}>{title}</h1>
      <p className={s.body}>{body}</p>
      <div className={s.actions}>
        <div className={s.buttons}>{children}</div>
      </div>
    </>
  );
}

function Invalid() {
  const t = useMessages("invite").invalid;
  const d = useMessages("common").download;
  const localize = useLocalizeHref();
  return (
    <Notice title={t.title} body={t.body}>
      <a className="button button--download" href={localize("/")}>
        {t.home}
      </a>
      <a className="button button--quiet" href={localize("/download")}>
        {d.downloadStella}
      </a>
    </Notice>
  );
}

function Busy() {
  const t = useMessages("invite").busy;
  return (
    <Notice title={t.title} body={t.body}>
      <button type="button" className="button button--download" onClick={() => window.location.reload()}>
        {t.retry}
      </button>
    </Notice>
  );
}

/** stella.sh/i/<code>: who invited you to what, and one way into Stella. The page itself never joins or sends anything. */
export function InviteScreen({ code, invite }: { code: string | null; invite: Lookup }) {
  const section = useRef<HTMLElement>(null);
  const dark = useSyncExternalStore(subscribeDark, readDark, () => false);
  useLayoutEffect(() => {
    if (section.current) section.current.dataset.tone = dark ? "dark" : "light";
  }, [dark]);
  return (
    <div className={`${l.root} ${s.root}`} data-landing-root="" data-native-scroll="">
      <LandingHeader getHref="/download" />
      <main>
        <section ref={section} className={s.screen} data-tone="light" data-state={invite.status === "ok" ? invite.kind : invite.status}>
          {invite.status === "ok" && code ? <ShownInvite code={code} invite={invite} /> : invite.status === "busy" ? <Busy /> : <Invalid />}
        </section>
      </main>
      <LandingFooter />
    </div>
  );
}