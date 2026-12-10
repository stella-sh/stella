import localFont from "next/font/local";
import { parseBlocks, type DemoInline } from "@/lib/demo";
import "./app.generated.css";
import "./app-look.css";

/** Ask Stella's chat keeps the older app look (app.generated.css, scoped to .sd) in Manrope. */
export const manrope = localFont({
  src: "./manrope.woff2",
  weight: "200 800",
  display: "swap",
  preload: false,
  variable: "--sd-manrope",
});

function Inline({ parts, links }: { parts: DemoInline[]; links?: boolean }) {
  return parts.map((part, i) => {
    if (part.bold) return <strong key={i}>{part.text}</strong>;
    if (part.code) return <code key={i}>{part.text}</code>;
    if (part.href)
      return (
        <a key={i} href={part.href} tabIndex={links ? undefined : -1}>
          {part.text}
        </a>
      );
    return part.text;
  });
}

export function Rich({ text, links }: { text: string; links?: boolean }) {
  return (
    <div className="markdown">
      {parseBlocks(text).map((block, i) =>
        block.kind === "p" ? (
          <p key={i}>
            <Inline parts={block.parts} links={links} />
          </p>
        ) : (
          <ul key={i}>
            {block.items.map((item, j) => (
              <li key={j}>
                <Inline parts={item} links={links} />
              </li>
            ))}
          </ul>
        ),
      )}
    </div>
  );
}