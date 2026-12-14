"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { LOCALES, NATIVE_NAMES, isLocalizedPath, localeSegment, localizeHref, splitLocale } from "@/i18n/config";
import { useDownloadHref } from "@/components/download-button";
import { useLocale, useMessages } from "@/i18n/client";

function GlobeIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.2">
      <circle cx="8" cy="8" r="6.4" />
      <path d="M1.8 8h12.4M8 1.6c1.8 1.9 2.7 4 2.7 6.4S9.8 12.5 8 14.4M8 1.6C6.2 3.5 5.3 5.6 5.3 8s.9 4.5 2.7 6.4" />
    </svg>
  );
}

/**
 * Footer language menu. Each language links to this page's own translation, or
 * to that language's home page when this page is English-only.
 */
export function LanguagePicker() {
  const locale = useLocale();
  const label = useMessages("common").footer.language;
  const pathname = usePathname() || "/";
  const ref = useRef<HTMLDetailsElement>(null);
  const { path } = splitLocale(pathname);
  const download = useDownloadHref("/download");
  const target = path === "/download" ? download : isLocalizedPath(path) ? path : "/";

  useEffect(() => {
    const details = ref.current;
    if (!details) return;
    const onPointerDown = (event: PointerEvent) => {
      if (details.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && details.open) {
        details.open = false;
        details.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  return (
    <details ref={ref} className="language-picker">
      <summary aria-label={`${label}: ${NATIVE_NAMES[locale]}`}>
        <GlobeIcon />
        <span lang={locale}>{NATIVE_NAMES[locale]}</span>
      </summary>
      <ul className="language-picker__list" aria-label={label}>
        {LOCALES.map((l) => (
          <li key={l}>
            <a
              href={localizeHref(l, target)}
              hrefLang={l}
              lang={l}
              dir="auto"
              aria-current={l === locale ? "true" : undefined}
              data-locale={localeSegment(l)}
            >
              {NATIVE_NAMES[l]}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}