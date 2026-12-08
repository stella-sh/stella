import Link from "next/link";
import { CopyPromptButton } from "@/components/copy-prompt-button";
import { DownloadButton, FreeNote, HeroAlso } from "@/components/download-button";
import { AppOpensNote } from "@/components/catalog/app-ui";
import cat from "@/components/catalog/catalog.module.css";
import type { CatalogAppEntry } from "@/lib/catalog-apps";
import o from "@/components/landing/opening.module.css";
import { DemoStill } from "@/components/stella-demo/demo-view";
import c from "@/components/chores/chore.module.css";
import { formatBytes, type ChoreGuide } from "@/lib/chores";
import { GUIDE_LABEL, pageDemo, type GuideEntry } from "@/lib/problems";
import h from "./how.module.css";

export function HowTitle({ text, id }: { text: string; id?: string }) {
  const cut = text.indexOf("? ");
  const long = text.length > 46 ? "" : undefined;
  if (cut < 0) {
    return (
      <h1 id={id} className={h.title} data-long={long}>
        {text}
      </h1>
    );
  }
  return (
    <h1 id={id} className={h.title} data-long={long}>
      {text.slice(0, cut + 1)} <span className={h.wide}>{text.slice(cut + 2)}</span>
    </h1>
  );
}

export function HeroCta({
  guide,
  desktopOnly = false,
  also,
  app,
}: { guide?: string; desktopOnly?: boolean; also?: { href: string; label: string }; app?: CatalogAppEntry } = {}) {
  return (
    <div className={[o.cta, h.heroCta, app ? cat.ctaWrap : ""].filter(Boolean).join(" ")}>
      <DownloadButton {...(guide ? { guide } : {})} {...(app ? { app: app.id } : {})} desktopOnly={desktopOnly} />
      {also ? <HeroAlso href={also.href}>{also.label}</HeroAlso> : null}
      <FreeNote {...(guide ? { guide } : {})} desktopOnly={desktopOnly} />
      {app ? <AppOpensNote app={app} /> : null}
    </div>
  );
}

export function PromptCard({ text }: { text: string }) {
  return (
    <div className={h.prompt}>
      <p className={h.promptText}>{text}</p>
      <div className={h.promptBar}>
        <span className={h.promptHint}>Paste it into Stella and press Enter.</span>
        <CopyPromptButton text={text} className={h.copy} />
      </div>
    </div>
  );
}

/** A chore guide's card shows its real sample output: the picture, the first lines of the file, or its name. */
function ChoreThumb({ chore }: { chore: ChoreGuide }) {
  const image = chore.proof.previews.find((p) => p.kind === "image");
  const text = chore.proof.previews.find((p) => p.kind === "text" && !p.log);
  const list = chore.proof.previews.find((p) => p.kind === "list");
  const file = chore.proof.files[0]!;
  return (
    <div className={c.thumb} aria-hidden="true">
      {image?.kind === "image" ? (
        // eslint-disable-next-line @next/next/no-img-element -- sample outputs are served as they are
        <img src={image.src} alt="" width={image.width} height={image.height} loading="lazy" decoding="async" />
      ) : text?.kind === "text" ? (
        <pre className={c.thumbText}>{text.text.split("\n").slice(0, 9).join("\n")}</pre>
      ) : list?.kind === "list" ? (
        <pre className={c.thumbText}>{list.items.map((item) => item.name).join("\n")}</pre>
      ) : (
        <div className={c.thumbFile}>
          <strong>{file.name}</strong>
          <span>
            {file.kind}, {formatBytes(file.bytes)}
          </span>
        </div>
      )}
    </div>
  );
}

function Thumb({ entry }: { entry: GuideEntry }) {
  return <div className={h.thumb}>{entry.kind === "chat" ? <DemoStill steps={pageDemo(entry.page)} /> : <ChoreThumb chore={entry.chore} />}</div>;
}

export function GuideCard({ page, level = 3 }: { page: GuideEntry; level?: 2 | 3 }) {
  const Title = level === 2 ? "h2" : "h3";
  return (
    <Link href={page.path} className={h.card}>
      <Thumb entry={page} />
      <Title className={h.cardTitle}>{page.h1}</Title>
      <p className={h.cardLede}>{page.lede}</p>
      <span className={h.cardMeta}>{page.kind === "chat" ? GUIDE_LABEL : "Mac and Windows steps"}</span>
    </Link>
  );
}

export function GuideGrid({ pages, findable = false }: { pages: GuideEntry[]; findable?: boolean }) {
  return (
    <ul className={h.cards}>
      {pages.map((page) => (
        <li
          key={page.path}
          {...(findable ? { "data-find": [page.h1, ...page.searchPhrases].join(" ").toLowerCase() } : {})}
        >
          <GuideCard page={page} />
        </li>
      ))}
    </ul>
  );
}
