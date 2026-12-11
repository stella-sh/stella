"use client";

import { useDownloadHref } from "@/components/download-button";
import { FooterLegalLinks } from "@/components/footer-legal-links";
import { homeFooterGroups } from "@/components/site-footer-groups";
import { StellaMark } from "@/components/stella-mark";
import o from "./closing.module.css";

function FooterLink({ href, label }: { href: string; label: string }) {
  const guided = useDownloadHref(href);
  return <a href={href.startsWith("/download") ? guided : href}>{label}</a>;
}

export function LandingFooter() {
  return (
    <footer className={o.footer} data-tone="dark" data-bg="#060609">
      <div className={o.footBrand}>
        <StellaMark size={26} />
        <span>Stella</span>
      </div>
      <nav className={o.footCols} aria-label="Footer">
        {homeFooterGroups.map((group) => (
          <div key={group.title}>
            <h3>{group.title}</h3>
            <ul>
              {group.items.map((item) => (
                <li key={item.label}>
                  {item.external ? (
                    <a href={item.href} target="_blank" rel="noopener noreferrer">
                      {item.label}
                    </a>
                  ) : (
                    <FooterLink href={item.href} label={item.label} />
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className={o.legal}>
        <FooterLegalLinks />
      </div>
    </footer>
  );
}
