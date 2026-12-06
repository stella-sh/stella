"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import {
  APP_STORE_URL,
  DownloadButton,
  PhoneStoreLink,
  PLAY_STORE_URL,
  SendToComputer,
  siteEvent,
  useDownloadHref,
  usePageApp,
  usePageGuide,
} from "@/components/download-button";
import { showAfterDownload, type InstallerOs } from "@/components/after-download";
import pg from "@/components/landing/page.module.css";
import { installCommand } from "@/lib/downloads";
import { detectPlatform, isPhonePlatform, type Platform } from "@/lib/platform";
import d from "./download.module.css";

type Row = {
  id: string;
  name: string;
  detail: string;
  platforms: Platform[];
  desktop: boolean;
  action: React.ReactNode;
};

function DesktopLink({ href: path, label, os }: { href: string; label: string; os?: InstallerOs }) {
  const href = useDownloadHref(path);
  return (
    <a
      className={d.action}
      href={href}
      onClick={os ? () => showAfterDownload(os, href) : undefined}
    >
      {label}
    </a>
  );
}

function CopyCommand() {
  const [copied, setCopied] = useState(false);
  const command = installCommand(usePageGuide(), usePageApp());
  return (
    <div className={d.command}>
      <code>{command}</code>
      <button
        type="button"
        className={d.action}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
          }
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

const subscribe = () => () => {};
const pendingPlatform = () => null;

export function DownloadOptions() {
  const platform = useSyncExternalStore(subscribe, detectPlatform, pendingPlatform);
  const phone = isPhonePlatform(platform);

  const rows: Row[] = [
    {
      id: "mac",
      name: "Mac",
      detail: "Apple silicon and Intel",
      platforms: ["mac"],
      desktop: true,
      action: <DesktopLink href="/download/mac" label="Download" os="mac" />,
    },
    {
      id: "windows",
      name: "Windows",
      detail: "Signed by FromYou, LLC. Open the .exe; the first launch takes about 10 to 15 seconds.",
      platforms: ["windows"],
      desktop: true,
      action: <DesktopLink href="/download/windows" label="Download" os="windows" />,
    },
    {
      id: "linux",
      name: "Linux",
      detail: "The .deb for Ubuntu, Debian and Mint; the one-line install for the rest",
      platforms: ["linux"],
      desktop: true,
      action: (
        <span className={d.actions}>
          <DesktopLink href="/download/linux-deb" label=".deb x64" />
          <DesktopLink href="/download/linux-deb-arm64" label=".deb arm64" />
        </span>
      ),
    },
    {
      id: "iphone",
      name: "iPhone and iPad",
      detail: "App Store",
      platforms: ["ios"],
      desktop: false,
      action: (
        <a className={d.action} href={APP_STORE_URL} target="_blank" rel="noopener noreferrer" onClick={() => siteEvent("app-store")}>
          Get the app
        </a>
      ),
    },
    {
      id: "android",
      name: "Android",
      detail: "Google Play",
      platforms: ["android"],
      desktop: false,
      action: (
        <a className={d.action} href={PLAY_STORE_URL} target="_blank" rel="noopener noreferrer" onClick={() => siteEvent("play-store")}>
          Get the app
        </a>
      ),
    },
    {
      id: "web",
      name: "Web",
      detail: "Chat with Stella in your browser",
      platforms: [],
      desktop: false,
      action: (
        <Link className={d.action} href="/chat">
          Open
        </Link>
      ),
    },
  ];

  const layoutPlatform = platform ?? "pending";
  const ordered = phone ? [...rows.filter((r) => !r.desktop), ...rows.filter((r) => r.desktop)] : rows;

  return (
    <>
      <section id="get" className={`${pg.hero} ${pg.center} ${d.hero} ${d.deviceView}`} data-tone="light" data-bg="#ffffff" data-download-platform={layoutPlatform}>
        <h1 className={pg.title}>Get Stella.</h1>
        <p className={pg.lede}>The best way to use your ChatGPT, Claude or Gemini plan.</p>
        <div className={pg.cta}>
          {!phone && <div className={d.desktopAction}><DownloadButton /></div>}
          <div className={d.iosOnly}><PhoneStoreLink platform="ios" /></div>
          <div className={d.androidOnly}><PhoneStoreLink platform="android" /></div>
          <div className={d.phoneAction}><SendToComputer /></div>
        </div>
      </section>

      <section className={`${d.list} ${d.deviceView}`} data-tone="light" data-bg="#ffffff" aria-labelledby="all-downloads" data-download-platform={layoutPlatform}>
        <h2 id="all-downloads" className={d.listTitle}>
          Every download
        </h2>
        <ul>
          {ordered.map((row) => (
            <li key={row.id} id={row.id} className={d.row} data-current={platform && row.platforms.includes(platform) ? "" : undefined} data-desktop={row.desktop ? "" : undefined}>
              <div className={d.label}>
                <strong>
                  {row.name}
                  {row.id === "iphone" || row.id === "android" ? (
                    <span className={`${d.yours} ${row.id === "iphone" ? d.iosBadge : d.androidBadge}`}>This device</span>
                  ) : platform && row.platforms.includes(platform) ? (
                    <span className={d.yours}>This device</span>
                  ) : null}
                </strong>
                <span>{row.detail}</span>
              </div>
              {row.desktop ? (
                <>
                  {!phone && (
                    <div className={d.desktopAction}>
                      {row.action}
                      {row.id === "linux" ? <CopyCommand /> : null}
                    </div>
                  )}
                  <span className={`${d.later} ${d.phoneAction}`}>On your computer</span>
                </>
              ) : row.action}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
