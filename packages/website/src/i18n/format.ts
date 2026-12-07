import { Fragment, createElement, type ReactNode } from "react";

export type Params = Record<string, string | number>;

/** Fills `{name}` placeholders. Unknown names stay as written. */
export function fmt(template: string, params?: Params): string {
  if (!params || template.indexOf("{") === -1) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export type RichRenderers = Record<string, (chunks: ReactNode, key: string) => ReactNode>;

const TAG = /<(\w+)>([\s\S]*?)<\/\1>|<(\w+)\/>/g;

/**
 * Renders a translated string with inline tags: `Free with <b>your plan</b>` or
 * `See <link>pricing</link>`, where each tag name maps to a renderer. `{name}`
 * placeholders are filled first. Tags do not nest.
 */
export function rich(template: string, renderers: RichRenderers, params?: Params): ReactNode {
  const text = fmt(template, params);
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const match of text.matchAll(TAG)) {
    const index = match.index ?? 0;
    if (index > last) out.push(text.slice(last, index));
    const name = match[1] ?? match[3]!;
    const render = renderers[name];
    const key = `${name}-${i++}`;
    out.push(render ? render(match[2] ?? "", key) : (match[2] ?? ""));
    last = index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return createElement(Fragment, null, ...out);
}

/** The text of a rich string without its tags (for aria labels, metadata, JSON-LD). */
export function plain(template: string, params?: Params): string {
  return fmt(template, params).replace(/<(\w+)>([\s\S]*?)<\/\1>/g, "$2").replace(/<\w+\/>/g, "");
}