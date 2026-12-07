import type { ReactNode } from "react";
import type { Locale } from "./config";
import { I18nProvider } from "./client";
import type { Messages } from "./messages/en";
import { getMessages } from "./server";

/** Server wrapper: hands the named namespaces of `locale` to client components below. */
export async function MessagesScope({
  locale,
  namespaces,
  children,
}: {
  locale: Locale;
  namespaces: (keyof Messages)[];
  children: ReactNode;
}) {
  const all = await getMessages(locale);
  const picked: Partial<Messages> = {};
  for (const ns of namespaces) (picked as Record<string, unknown>)[ns] = all[ns];
  return (
    <I18nProvider locale={locale} messages={picked}>
      {children}
    </I18nProvider>
  );
}