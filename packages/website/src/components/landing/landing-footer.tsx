"use client";

import { useDownloadHref } from "@/components/download-button";
import { FooterLegalLinks } from "@/components/footer-legal-links";
import { LanguagePicker } from "@/components/language-picker";
import { homeFooterGroups } from "@/components/site-footer-groups";
import { StellaMark } from "@/components/stella-mark";
import { useLocalizeHref, useMessages } from "@/i18n/client";
import o from "./closing.module.css";

function FooterLink({ href, label }: { href: string; label: string }) {
  const localize = useLocalizeHref();
  const path = localize(href);
  const guided = useDownloadHref(path);
  return <a href={href.startsWith("/download") ? guided : path}>{label}</a>;
}

export function LandingFooter() {
  const f = useMessages("common").footer;
  return (
    <footer className={o.footer} data-tone="dark" data-bg="#060609">
      <div className={o.footBrand}>
        <StellaMark size={26} />
        <span>Stella</span>
      </div>
      <nav className={o.footCols} aria-label={f.label}>
        {homeFooterGroups.map((group) => (
          <div key={group.title}>
            <h3>{f[group.title]}</h3>
            <ul>
              {group.items.map((item) => (
                <li key={item.label}>
                  {item.external ? (
                    <a href={item.href} target="_blank" rel="noopener noreferrer">
                      {f[item.label]}
                    </a>
                  ) : (
                    <FooterLink href={item.href} label={f[item.label]} />
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className={o.legal}>
        <LanguagePicker />
        <FooterLegalLinks />
      </div>
    </footer>
  );
}