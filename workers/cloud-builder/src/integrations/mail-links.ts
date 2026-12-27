// Only explicit reads expose destinations. Keep signed URLs out of previews,
// the background sorter and the text used to check drafts before sending.
export type MailLink = { label: string; url: string };

const entities: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
const decode = (value: string): string =>
  value.replace(/&(amp|quot|apos|lt|gt|nbsp|#\d+|#x[\da-f]+);/giu, (match, name: string) => {
    if (!name.startsWith("#")) return entities[name.toLowerCase()] ?? match;
    const point = Number(name.replace(/^#/u, "0"));
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });

// A reply attribution belongs to its quote, not to an earlier line starting
// with "On". Keep inline answers and ordinary comparisons such as "> 50%".
export const replyText = (value: string): string => {
  const lines = value.replace(/\r\n?/gu, "\n").split("\n");
  const reply: string[] = [];
  let quoting = false;
  for (const line of lines) {
    if (/^\s*>/u.test(line)) {
      const attributed = /^On .{1,500}wrote:$/iu.test(reply.at(-1)?.trim() ?? "");
      if (attributed) reply.pop();
      if (attributed || quoting || !/^\s*>[= ]*\d/u.test(line)) {
        quoting = true;
        continue;
      }
    }
    quoting = false;
    reply.push(line);
  }
  return reply.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
};

export const renderMailHtml = async (source: string) => {
  // Remove known reply containers before collecting text and links. An
  // ordinary blockquote can be part of the author's answer.
  const visible = new HTMLRewriter()
    .on('head, script, style, .gmail_quote, .gmail_attr, blockquote[type="cite"]', {
      element(element) { element.remove(); },
    })
    .on("br, p, div, tr, li, h1, h2, h3, h4, h5, h6, blockquote, pre", {
      element(element) {
        element.before("\n");
        if (element.tagName !== "br") element.after("\n");
      },
    })
    .on("td, th", { element(element) { element.after(" "); } });
  const html = await visible.transform(new Response(source)).text();
  const chunks: string[] = [];
  const reader = new HTMLRewriter().onDocument({ text(chunk) { chunks.push(chunk.text); } });
  await reader.transform(new Response(html)).text();
  const text = decode(chunks.join(""))
    .replace(/[ \t]+/gu, " ")
    .replace(/ *\r?\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return { text, html };
};
const footer = /^(?:facebook|instagram|twitter|linkedin|youtube|pinterest|tiktok|privacy(?: policy| statement)?|terms(?: of (?:use|service))?|x)$/iu;
const action = /\b(?:sign[ -]?in|log[ -]?in|verif\w*|confirm\w*|activat\w*|reset|password|register|registration|complete|accept|approve|continue|track\w*|invoice|receipt|order|payment|pay|download|redeem|join|unsubscribe)\b/iu;

export const mailLinks = async (html: string): Promise<MailLink[]> => {
  if (!html) return [];
  const links = new Map<string, MailLink>();
  let current: MailLink | undefined;
  // Use the Worker's streaming parser, not a tag regex: quoted attributes,
  // nested button text and image alt labels all occur in transactional mail.
  const reader = new HTMLRewriter()
    .on("a[href]", {
      element(element) {
        current = undefined;
        const url = decode(element.getAttribute("href") ?? "").trim();
        if (!/^(?:https?:\/\/|mailto:|tel:)/iu.test(url) || /[\s<>]/u.test(url)) return;
        const link = { url, label: "" };
        current = link;
        const fallback = element.getAttribute("aria-label") || element.getAttribute("title") || "";
        element.onEndTag(() => {
          current = undefined;
          link.label = decode(link.label.trim() || fallback).replace(/\s+/gu, " ").trim().slice(0, 120);
          if (!link.label || footer.test(link.label)) return;
          const prior = links.get(url);
          if (!prior || action.test(link.label)) links.set(url, link);
        });
      },
      text(chunk) {
        if (current && current.label.length < 512) current.label += chunk.text;
      },
    })
    .on("a[href] img[alt]", {
      element(image) {
        if (current && !current.label.trim()) current.label = image.getAttribute("alt") ?? "";
      },
    });
  await reader.transform(new Response(html)).text();
  return [...links.values()].sort((a, b) => Number(action.test(b.label)) - Number(action.test(a.label)));
};

// Budget whole destinations before clipping prose, including when a long
// newsletter puts the button past the text cutoff. Never cut a signed href.
export const threadBody = (text: string, links: MailLink[], limit: number): string => {
  let count = 0;
  let suffix = "";
  for (const { label, url } of links) {
    if (count === 6) break;
    const line = label === url ? url : `${label}: ${url}`;
    const next = `${suffix || "\n\nLinks:"}\n${line}`;
    if (next.length > limit || (count > 0 && next.length > Math.max(2_400, limit - 1_200))) continue;
    count++;
    suffix = next;
  }
  const room = limit - suffix.length;
  const body = text.slice(0, room);
  if (body === text || /\s/u.test(text[room] ?? "")) return body + suffix;
  return body.replace(/https?:\/\/\S*$/iu, "").trimEnd() + suffix;
};
