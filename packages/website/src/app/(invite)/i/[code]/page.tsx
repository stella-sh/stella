import type { Metadata } from "next";
import { cache } from "react";
import { InviteScreen } from "@/components/invite/invite-screen";
import { OG_LOCALES } from "@/i18n/config";
import { MessagesScope } from "@/i18n/scope";
import { getMessages } from "@/i18n/server";
import { countInviteRender, inviteCode, lookupInvite, visitorLocale, type InviteLookup } from "@/lib/invite";
import { inviteHeadline } from "@/lib/invite-text";
import { OG_BASE, STELLA_X_HANDLE } from "@/lib/social-metadata";

type Props = { params: Promise<{ code: string }> };

const NO_INDEX: Metadata["robots"] = { index: false, follow: false, googleBot: { index: false, follow: false } };

const resolve = cache(async (raw: string): Promise<{ code: string | null; result: InviteLookup }> => {
  const code = inviteCode(raw);
  return { code, result: code ? await lookupInvite(code) : { status: "invalid" } };
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { code, result } = await resolve((await params).code);
  if (!code || result.status !== "ok") return { robots: NO_INDEX };
  const locale = await visitorLocale();
  const m = (await getMessages(locale)).invite;
  const title = inviteHeadline(m, result);
  const description = m.meta.description;
  const image = { url: `/i/${code}/image`, width: 1200, height: 630, alt: title };
  return {
    title: { absolute: title },
    description,
    robots: NO_INDEX,
    openGraph: { ...OG_BASE, locale: OG_LOCALES[locale], type: "website", url: `/i/${code}`, title, description, images: [image] },
    twitter: { card: "summary_large_image", site: STELLA_X_HANDLE, title, description, images: [image] },
  };
}

export default async function InvitePage({ params }: Props) {
  const [{ code, result }, locale] = await Promise.all([resolve((await params).code), visitorLocale()]);
  await countInviteRender(result);
  return (
    <MessagesScope locale={locale} namespaces={["invite"]}>
      <InviteScreen code={code} invite={result} />
    </MessagesScope>
  );
}