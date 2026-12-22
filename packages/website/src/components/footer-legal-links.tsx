"use client";

import Link from "next/link";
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
          <Link href="/privacy" prefetch={false}>{f.privacyPolicy}</Link>
        </li>
        <li>
          <Link href="/terms" prefetch={false}>{f.termsOfService}</Link>
        </li>
        <li>
          <Link href="/copyright" prefetch={false}>{f.copyright}</Link>
        </li>
        <li>
          <Link href="/delete-account" prefetch={false}>{f.deleteAccount}</Link>
        </li>
        <li>
          <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
        </li>
      </ul>
    </>
  );
}
