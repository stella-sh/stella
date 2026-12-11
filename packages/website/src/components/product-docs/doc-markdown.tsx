import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { getProductDoc } from "@/lib/product-docs";
import { getSiteUrl } from "@/lib/site-url";

/**
 * Renders the product docs' small markdown subset (`##` headings, `- ` lists, paragraphs, `**bold**`,
 * `code`, [links](url) and bare URLs) as a page. Links to the agents' `.md` files on this site go to
 * the matching human page instead.
 */

type Block =
  | { kind: "h2"; text: string; id: string }
  | { kind: "p"; text: string }
  | { kind: "ul"; items: string[] };

export const headingId = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export function parseDocMarkdown(source: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: string[] | null = null;
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "p", text: paragraph.join(" ") });
    paragraph = [];
    if (list) blocks.push({ kind: "ul", items: list });
    list = null;
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    const heading = /^#{2,3}\s+(.+)$/.exec(line);
    if (heading?.[1]) {
      flush();
      blocks.push({ kind: "h2", text: heading[1], id: headingId(heading[1]) });
      continue;
    }
    const item = /^[-*]\s+(.+)$/.exec(line);
    if (item?.[1]) {
      if (paragraph.length) {
        blocks.push({ kind: "p", text: paragraph.join(" ") });
        paragraph = [];
      }
      (list ??= []).push(item[1]);
      continue;
    }
    if (list) {
      blocks.push({ kind: "ul", items: list });
      list = null;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Where a docs URL should go on the site, and what a bare one should read as. */
function resolveHref(url: string): { href: string; label: string; internal: boolean } {
  const site = getSiteUrl();
  let parsed: URL;
  try {
    parsed = new URL(url, site);
  } catch {
    return { href: url, label: url, internal: false };
  }
  const sameSite = parsed.origin === site.origin || parsed.hostname === "stella.sh";
  if (!sameSite) return { href: parsed.href, label: url.replace(/^https?:\/\//, ""), internal: false };
  let path = parsed.pathname;
  const doc = /^\/docs\/([a-z0-9-]+)\.md$/.exec(path)?.[1];
  if (doc && getProductDoc(doc)) {
    return { href: `/docs/${doc}`, label: getProductDoc(doc)!.title, internal: true };
  }
  if (path === "/docs.md") path = "/docs";
  if (path === "/learn-more/whats-new.md") path = "/learn-more/whats-new";
  return { href: `${path}${parsed.search}${parsed.hash}`, label: `stella.sh${path === "/" ? "" : path}`, internal: true };
}

function DocLink({ url, label }: { url: string; label?: string }) {
  const target = resolveHref(url);
  const text = label ?? target.label;
  if (target.internal && !/\.(md|txt|sh|ps1)$/.test(target.href.split(/[?#]/)[0] ?? "")) {
    return <Link href={target.href}>{text}</Link>;
  }
  return (
    <a href={target.href} {...(target.internal ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
      {text}
    </a>
  );
}

const INLINE = /\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)/g;

function Inline({ text }: { text: string }): ReactNode {
  const parts: ReactNode[] = [];
  text.split(/`([^`]+)`/g).forEach((chunk, i) => {
    if (i % 2) {
      parts.push(<code key={`c${i}`}>{chunk}</code>);
      return;
    }
    let last = 0;
    for (const match of chunk.matchAll(INLINE)) {
      const at = match.index ?? 0;
      if (at > last) parts.push(<Fragment key={`t${i}-${last}`}>{chunk.slice(last, at)}</Fragment>);
      let consumed = match[0].length;
      if (match[1] !== undefined) {
        parts.push(
          <strong key={`b${i}-${at}`}>
            <Inline text={match[1]} />
          </strong>,
        );
      } else if (match[2] !== undefined && match[3] !== undefined) {
        parts.push(<DocLink key={`l${i}-${at}`} url={match[3]} label={match[2]} />);
      } else if (match[4] !== undefined) {
        const url = match[4].replace(/[.,;:!?]+$/, "");
        consumed = url.length;
        parts.push(<DocLink key={`u${i}-${at}`} url={url} />);
      }
      last = at + consumed;
    }
    if (last < chunk.length) parts.push(<Fragment key={`t${i}-${last}`}>{chunk.slice(last)}</Fragment>);
  });
  return <>{parts}</>;
}

export function DocMarkdown({ source, className }: { source: string; className?: string }) {
  const blocks = parseDocMarkdown(source);
  return (
    <div className={className}>
      {blocks.map((block, i) => {
        if (block.kind === "h2") {
          return (
            <h2 key={i} id={block.id}>
              {block.text}
            </h2>
          );
        }
        if (block.kind === "ul") {
          return (
            <ul key={i}>
              {block.items.map((item, j) => (
                <li key={j}>
                  <Inline text={item} />
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={i}>
            <Inline text={block.text} />
          </p>
        );
      })}
    </div>
  );
}

export { Inline as DocInline };
