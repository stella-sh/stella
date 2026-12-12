import { fileDisplayName } from "@stella/contracts/file-display-name";
import { parseBlocks, parseInline, type DemoInline } from "@/lib/demo";
import { HERO_FILE_KINDS, HERO_ICON_VIEWS, HERO_ICONS } from "./app-icons.generated";
import type { AppRow } from "./script";
import s from "./hero-app.module.css";

export function Glyph({ name, size }: { name: keyof typeof HERO_ICONS; size: number }) {
  const box = HERO_ICON_VIEWS[name] ?? 24;
  return <svg width={size} height={size} viewBox={`0 0 ${box} ${box}`} aria-hidden="true" dangerouslySetInnerHTML={{ __html: HERO_ICONS[name] }} />;
}

function Inline({ parts }: { parts: DemoInline[] }) {
  return parts.map((part, i) => {
    if (part.bold) return <strong key={i}>{part.text}</strong>;
    if (part.code) return <code key={i}>{part.text}</code>;
    if (part.href)
      return (
        <a key={i} href={part.href} tabIndex={-1}>
          {part.text}
        </a>
      );
    return part.text;
  });
}

/** The reply's markdown: paragraphs, lists, bold, code and links. */
export function Markdown({ text }: { text: string }) {
  return parseBlocks(text).map((block, i) =>
    block.kind === "p" ? (
      <p key={i}>
        <Inline parts={block.parts} />
      </p>
    ) : (
      <ul key={i}>
        {block.items.map((item, j) => (
          <li key={j}>
            <Inline parts={item} />
          </li>
        ))}
      </ul>
    ),
  );
}

const fileKind = (name: string) => {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return `file:${(ext && HERO_FILE_KINDS[ext]) || "text"}` as keyof typeof HERO_ICONS;
};

/** FilePills, variant "bubble": the files a reply made, under its text. */
function FilePills({ files }: { files: string[] }) {
  return (
    <span className={s.pills}>
      {files.map((file) => (
        <span key={file} className={s.pill}>
          <span className={s.pillOpen}>
            <Glyph name={fileKind(file)} size={14} />
            <span className={s.pillName}>{fileDisplayName(file.split("/").pop() ?? file)}</span>
          </span>
          <span className={s.pillMore}>
            <Glyph name="chevronDown" size={12} />
          </span>
        </span>
      ))}
    </span>
  );
}

export type RowLabels = { you: string; stella: string };

/** One chat row; `labels` names the speaker for screen readers where the chat is read out. */
export function AppRowView({ row, labels, onPreview }: { row: AppRow; labels?: RowLabels | null; onPreview?: (src: string, alt: string) => void }) {
  if (row.kind === "user") {
    return (
      <div className={`${s.bubble} ${s.user}`}>
        {labels ? <span className={s.sr}>{`${labels.you} `}</span> : null}
        {row.text}
      </div>
    );
  }
  if (row.kind === "assistant") {
    return (
      <>
        <div className={`${s.bubble} ${s.assistant}`}>
          {labels ? <span className={s.sr}>{`${labels.stella} `}</span> : null}
          <Markdown text={row.text} />
          {row.files?.length ? <FilePills files={row.files} /> : null}
        </div>
        {row.previews && (
          <div className={s.previews}>
            {row.previews.map(({ src, alt }) => (
              <button type="button" key={src} data-preview="" onClick={() => onPreview?.(src, alt)}>
                {/* eslint-disable-next-line @next/next/no-img-element -- fixed-size optimized demo files */}
                <img src={src} alt={alt} width="160" height="120" loading="lazy" />
              </button>
            ))}
          </div>
        )}
      </>
    );
  }
  // FilePreviewCardShell (actions hidden): an eyebrow and title over the card's body.
  const { card } = row;
  return (
    <div className={s.card}>
      <div className={s.cardHead}>
        {card.kind ? <span className={s.cardEyebrow}>{card.kind}</span> : null}
        <span className={s.cardTitle}>{card.title}</span>
      </div>
      {card.image ? (
        // eslint-disable-next-line @next/next/no-img-element -- a demo's own small result image
        <img className={s.cardImage} src={card.image.src} alt={card.image.alt} width={card.image.width} height={card.image.height} loading="lazy" />
      ) : null}
      {card.lines?.length ? (
        <ul className={s.cardLines}>
          {card.lines.map((line) => (
            <li key={line}>
              <Inline parts={parseInline(line)} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}