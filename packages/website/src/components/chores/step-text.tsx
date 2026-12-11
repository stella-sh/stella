import Link from "next/link";
import { Fragment, type ReactNode } from "react";

const TOKEN = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;

/** Renders the small Markdown a chore step uses: links, **bold** and `code`. Sample files download; other sites open in a new tab. */
export function StepText({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match.index > last) out.push(<Fragment key={last}>{text.slice(last, match.index)}</Fragment>);
    const [, label, href, bold, code] = match;
    const key = match.index;
    if (href && label) {
      if (href.startsWith("/how-files/")) {
        out.push(
          <a key={key} href={href} download>
            {label}
          </a>,
        );
      } else if (href.startsWith("/")) {
        out.push(
          <Link key={key} href={href}>
            {label}
          </Link>,
        );
      } else {
        out.push(
          <a key={key} href={href} target="_blank" rel="noopener noreferrer">
            {label}
          </a>,
        );
      }
    } else if (bold) out.push(<strong key={key}>{bold}</strong>);
    else if (code) out.push(<code key={key}>{code}</code>);
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(<Fragment key={last}>{text.slice(last)}</Fragment>);
  return <>{out}</>;
}