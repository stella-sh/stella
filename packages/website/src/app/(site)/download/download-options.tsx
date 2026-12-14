"use client";

import Link from "next/link";
import { useContext, useState, useSyncExternalStore } from "react";
import {
  APP_STORE_URL,
  DownloadButton,
  FirstTask,
  FreeNote,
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
import { useLocalizeHref, useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import { installCommand } from "@/lib/downloads";
import { detectPlatform, isPhonePlatform, type Platform } from "@/lib/platform";
import d from "./download.module.css";

type Row = {
  id: string;
  name: string;
  detail: React.ReactNode;
  platforms: Platform[];
  desktop: boolean;
  action: React.ReactNode;
};

function DesktopLink({ href: path, label, os }: { href: string; label: React.ReactNode; os?: InstallerOs }) {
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

const ltr = (chunks: React.ReactNode, key: string) => (
  <span key={key} className="ltr">
    {chunks}
  </span>
);

function CopyCommand() {
  const t = useMessages("common").download;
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
        {copied ? t.copied : t.copy}
      </button>
    </div>
  );
}

const subscribe = () => () => {};
const pendingPlatform = () => null;

export function DownloadOptions() {
  const task = useContext(FirstTask);
  const platform = useSyncExternalStore(subscribe, detectPlatform, pendingPlatform);
  const phone = isPhonePlatform(platform);
  const m = useMessages("downloadPage");
  const localize = useLocalizeHref();

  const rows: Row[] = [
    {
      id: "mac",
      name: "Mac",
      detail: m.rows.mac.detail,
      platforms: ["mac"],
      desktop: true,
      action: <DesktopLink href="/download/mac" label={m.actions.download} os="mac" />,
    },
    {
      id: "windows",
      name: "Windows",
      detail: rich(m.rows.windows.detail, { ltr }),
      platforms: ["windows"],
      desktop: true,
      action: <DesktopLink href="/download/windows" label={m.actions.download} os="windows" />,
    },
    {
      id: "linux",
      name: "Linux",
      detail: rich(m.rows.linux.detail, { ltr }),
      platforms: ["linux"],
      desktop: true,
      action: (
        <span className={d.actions}>
          <DesktopLink href="/download/linux-deb" label={<span className="ltr">.deb x64</span>} />
          <DesktopLink href="/download/linux-deb-arm64" label={<span className="ltr">.deb arm64</span>} />
        </span>
      ),
    },
    {
      id: "iphone",
      name: m.rows.iphone.name,
      detail: "App Store",
      platforms: ["ios"],
      desktop: false,
      action: (
        <a className={d.action} href={APP_STORE_URL} target="_blank" rel="noopener noreferrer" onClick={() => siteEvent("app-store")}>
          {m.actions.getTheApp}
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
          {m.actions.getTheApp}
        </a>
      ),
    },
    {
      id: "web",
      name: m.rows.web.name,
      detail: m.rows.web.detail,
      platforms: [],
      desktop: false,
      action: (
        <Link className={d.action} href={localize("/chat")}>
          {m.actions.open}
        </Link>
      ),
    },
  ];

  const layoutPlatform = platform ?? "pending";
  const ordered = phone ? [...rows.filter((r) => !r.desktop), ...rows.filter((r) => r.desktop)] : rows;

  return (
    <>
      <section id="get" className={`${pg.hero} ${pg.center} ${d.hero} ${d.deviceView}`} data-tone="light" data-bg="#ffffff" data-download-platform={layoutPlatform}>
        <h1 className={pg.title}>{m.hero.title}</h1>
        <p className={pg.lede}>{m.hero.lede}</p>
        <div className={pg.cta}>
          {!phone && <div className={d.desktopAction}><DownloadButton /></div>}
          <div className={d.iosOnly}><PhoneStoreLink platform="ios" /></div>
          <div className={d.androidOnly}><PhoneStoreLink platform="android" /></div>
          <div className={d.phoneAction}><SendToComputer /></div>
          <FreeNote />
        </div>
        {task && (
          <div className={d.tasks} role="group" aria-labelledby="first-task">
            <p id="first-task">{m.task.label}</p>
            {[m.task.day, m.task.computer, m.task.weekend].map((text) => (
              <button
                key={text}
                type="button"
                aria-pressed={task.selected === text}
                onClick={() => task.choose(task.selected === text ? undefined : text)}
              >
                {text}
              </button>
            ))}
          </div>
        )}
      </section>

      <section className={`${d.list} ${d.deviceView}`} data-tone="light" data-bg="#ffffff" aria-labelledby="all-downloads" data-download-platform={layoutPlatform}>
        <h2 id="all-downloads" className={d.listTitle}>
          {m.list.title}
        </h2>
        <ul>
          {ordered.map((row) => (
            <li key={row.id} id={row.id} className={d.row} data-current={platform && row.platforms.includes(platform) ? "" : undefined} data-desktop={row.desktop ? "" : undefined}>
              <div className={d.label}>
                <strong>
                  {row.name}
                  {row.id === "iphone" || row.id === "android" ? (
                    <span className={`${d.yours} ${row.id === "iphone" ? d.iosBadge : d.androidBadge}`}>{m.list.thisDevice}</span>
                  ) : platform && row.platforms.includes(platform) ? (
                    <span className={d.yours}>{m.list.thisDevice}</span>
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
                  <span className={`${d.later} ${d.phoneAction}`}>{m.list.onYourComputer}</span>
                </>
              ) : row.action}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
