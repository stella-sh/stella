"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { DEFAULT_LOCALE, localizeHref, type Locale } from "./config";
import type { Messages } from "./messages/en";

type Ctx = { locale: Locale; messages: Partial<Messages> };

const I18nContext = createContext<Ctx>({ locale: DEFAULT_LOCALE, messages: {} });

/**
 * Hands translated messages to client components. The root layout provides the
 * shared `common` namespace; a page nests another provider with its own namespaces,
 * so each page only ships the strings it uses.
 */
export function I18nProvider({
  locale,
  messages,
  children,
}: {
  locale: Locale;
  messages: Partial<Messages>;
  children: ReactNode;
}) {
  const parent = useContext(I18nContext);
  const value = useMemo<Ctx>(
    () => ({ locale, messages: parent.locale === locale ? { ...parent.messages, ...messages } : messages }),
    [locale, messages, parent],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(I18nContext).locale;
}

/** One namespace of messages; throws if no provider above handed it down. */
export function useMessages<K extends keyof Messages>(namespace: K): Messages[K] {
  const { messages } = useContext(I18nContext);
  const found = messages[namespace];
  if (!found) throw new Error(`i18n: namespace "${String(namespace)}" was not provided to this page`);
  return found as Messages[K];
}

/** Localizes site links for the current language (English-only pages keep their URL). */
export function useLocalizeHref(): (href: string) => string {
  const locale = useLocale();
  return useMemo(() => (href: string) => localizeHref(locale, href), [locale]);
}