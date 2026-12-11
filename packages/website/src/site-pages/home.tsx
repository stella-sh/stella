import type { Metadata } from "next";
import { Landing } from "@/components/landing/landing";
import type { Locale } from "@/i18n/config";
import { MessagesScope } from "@/i18n/scope";
import { localeAlternates } from "@/i18n/server";
import { websiteOpenGraph } from "@/lib/social-metadata";

export async function homeMetadata(locale: Locale): Promise<Metadata> {
  return {
    alternates: localeAlternates("/", locale),
    openGraph: websiteOpenGraph("/", {}, locale),
  };
}

export function HomePage({ locale }: { locale: Locale }) {
  return (
    <MessagesScope locale={locale} namespaces={["landing"]}>
      <Landing locale={locale} />
    </MessagesScope>
  );
}
