import type { Metadata } from "next";
import { DownloadTasks } from "@/components/download-button";
import { PageShell } from "@/components/landing/page-shell";
import { DownloadOptions } from "@/app/(site)/download/download-options";
import d from "@/app/(site)/download/download.module.css";
import type { Locale } from "@/i18n/config";
import { MessagesScope } from "@/i18n/scope";
import { getMessages, localeAlternates } from "@/i18n/server";
import { detectPhonePlatform } from "@/lib/platform";
import { websiteOpenGraph } from "@/lib/social-metadata";

export async function downloadMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).downloadPage;
  return {
    title: m.meta.title,
    description: m.meta.description,
    alternates: localeAlternates("/download", locale),
    openGraph: websiteOpenGraph("/download", {}, locale),
  };
}

const PHONE_LAYOUT_INIT = `try {
  const phone = (${detectPhonePlatform.toString()})(navigator.userAgent, navigator.maxTouchPoints);
  if (phone) document.documentElement.dataset.downloadPhone = phone;
} catch {}`;

export function DownloadPage({ locale }: { locale: Locale }) {
  return (
    <MessagesScope locale={locale} namespaces={["downloadPage"]}>
      <DownloadTasks>
        <PageShell getHref="#get" className={d.page}>
          <script dangerouslySetInnerHTML={{ __html: PHONE_LAYOUT_INIT }} />
          <DownloadOptions />
        </PageShell>
      </DownloadTasks>
    </MessagesScope>
  );
}