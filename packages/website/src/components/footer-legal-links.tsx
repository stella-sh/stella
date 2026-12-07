"use client";

import { useMessages } from "@/i18n/client";

export const SUPPORT_EMAIL = "contact@stella.sh";

export function FooterLegalLinks() {
  const f = useMessages("common").footer;
  const year = new Date().getFullYear();
  return (
    <>
      <p className="footer-operator">&copy; {year} FromYou, LLC</p>
      <ul className="legal-links">
        <li>
          <a href="/privacy">{f.privacyPolicy}</a>
        </li>
        <li>
          <a href="/terms">{f.termsOfService}</a>
        </li>
        <li>
          <a href="/copyright">{f.copyright}</a>
        </li>
        <li>
          <a href="/delete-account">{f.deleteAccount}</a>
        </li>
        <li>
          <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
        </li>
      </ul>
    </>
  );
}
