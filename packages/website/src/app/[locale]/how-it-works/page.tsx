import { permanentRedirect } from "next/navigation";
import { localizeHref } from "@/i18n/config";
import { localeParam } from "@/i18n/server";

type Props = { params: Promise<{ locale: string }> };

export default async function LocaleHowItWorksRedirect({ params }: Props) {
  permanentRedirect(localizeHref(await localeParam(params), "/learn-more#overview"));
}
