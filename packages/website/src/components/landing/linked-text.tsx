import Link from "next/link";
import { Fragment } from "react";
import { localizeHref, type Locale } from "@/i18n/config";
import { linkParts } from "@/lib/answers";

function CodeText({ text }: { text: string }) {
  const bits = text.split(/`([^`]+)`/g);
  if (bits.length === 1) return <>{text}</>;
  return (
    <>
      {bits.map((bit, i) => (i % 2 ? <code key={i}>{bit}</code> : <Fragment key={i}>{bit}</Fragment>))}
    </>
  );
}

/** Renders `[label](href)` links and `code` spans; site links point at `locale`'s copy when one exists. */
export function LinkedText({ text, locale = "en" }: { text: string; locale?: Locale }) {
  return (
    <>
      {linkParts(text).map((part, i) =>
        "href" in part ? (
          part.href.startsWith("/") ? (
            <Link key={i} href={localizeHref(locale, part.href)}>
              {part.label}
            </Link>
          ) : (
            <a key={i} href={part.href} target="_blank" rel="noopener noreferrer">
              {part.label}
            </a>
          )
        ) : (
          <CodeText key={i} text={part.text} />
        ),
      )}
    </>
  );
}
