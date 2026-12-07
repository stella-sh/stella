# stella.sh translations

English stays at `/`; the other 27 app languages (`@stella/contracts/locales`) live under
`/<segment>/…` (`/de/pricing`, `/zh-hans/engines`, `/ar/ai/stella-vs-openclaw`). Only the public
marketing pages are translated (`LOCALIZED_STATIC_PATHS` + `LOCALIZED_AI_SLUGS` in `config.ts`);
guides, docs, legal, What's New, sign-in, billing, chat, APIs and every `.md`/`.txt` file stay
English at their one URL.

## How it fits together

- `app/(site)/` is the English tree with its own root layout; `app/[locale]/` is the translated
  tree (another root layout, `generateStaticParams` over the 27 segments, `dynamicParams = false`).
  Both render `components/site-document.tsx`, which sets `<html lang dir>` and provides `common`.
- A translated page is one component in `src/site-pages/<page>.tsx` that takes `locale`:
  `export function PricingPage({ locale })` + `export async function pricingMetadata(locale)`.
  `app/(site)/pricing/page.tsx` renders it with `"en"`, `app/[locale]/pricing/page.tsx` with the
  route's locale (`localeParam(params)`).
- Messages: English source in `messages/en/<namespace>.ts` (plain object literals, no `as const`),
  translations in `messages/<locale>.json` (all namespaces, same shape). `getMessages(locale)`
  lays a translation over English, so a missing string shows English instead of breaking.
- Server components: `const m = (await getMessages(locale)).pricing`.
  Client components: `const m = useMessages("pricing")`; the page wraps its tree in
  `<MessagesScope locale={locale} namespaces={["pricing"]}>` so only that namespace ships.
  `common` is always there (header, footer, download buttons, language picker).
- Links: `localizeHref(locale, "/pricing")` (server) or `useLocalizeHref()` (client). English-only
  pages, anchors and external URLs pass through unchanged.
- Placeholders: `{name}` via `fmt(text, { name })`; inline markup via `rich(text, { b: (c, k) => <b key={k}>{c}</b> })`
  with `<b>…</b>` / `<link>…</link>` tags in the string; `plain(text)` strips tags for metadata.
  Numbers that come from code (prices, limits, benchmark figures) go in as placeholders so a
  translation can never drift from the verified value.
- Metadata: `alternates: localeAlternates(path, locale, { types: { "text/markdown": "/x.md" } })`
  (canonical, hreflang for all 28 + `x-default`; the `.md` alternate only on English) and
  `openGraph: websiteOpenGraph(path, { title, description }, locale)`.
- RTL (`ar`, `he`): `<html dir="rtl">`. `code`, `kbd`, `pre` and `.ltr` stay left-to-right
  (globals.css). Prefer logical CSS (`margin-inline-start`, `inset-inline-end`, `text-align: start`).

## Updating copy

Change the English in `messages/en/*.ts`, then run `bun scripts/i18n.ts export` (writes
`src/i18n/en.source.json`, the translators' source) and `bun scripts/i18n.ts check`, which lists every
locale key that is missing, stale (English changed since it was translated), or broke a
placeholder, tag or brand name. Brand and product names stay as written in every language:
Stella, Claude, Claude Code, ChatGPT, Codex, Gemini, OpenAI, Anthropic, Google, FROMYOU, LLC.