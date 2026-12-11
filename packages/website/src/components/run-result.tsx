import { CopyPromptButton } from "@/components/copy-prompt-button";
import {
  RUN_RESULTS,
  RUN_RESULT_LABELS,
  type RunImage,
  type RunResult as RunResultData,
  type RunResultId,
  type RunResultLabels,
} from "@/lib/run-results";
import type { CopyPromptLabels } from "@/components/copy-prompt-labels";
import r from "./run-result.module.css";

function Shot({ image }: { image: RunImage }) {
  return (
    <figure className={r.shot}>
      {/* eslint-disable-next-line @next/next/no-img-element -- small real captures, served as-is */}
      <img src={image.src} alt={image.label} width={image.w} height={image.h} loading="lazy" decoding="async" />
      <figcaption>{image.label}</figcaption>
    </figure>
  );
}

/**
 * A real run: the ask as it was typed, what it left, and a note. Translated pages pass
 * `labels`, the translated `note` and `lang` (the ask stays as typed, in English).
 */
export function RunResult({
  id,
  title,
  labels = RUN_RESULT_LABELS,
  note,
  lang,
  copyLabels,
}: {
  id: RunResultId;
  title?: string;
  labels?: RunResultLabels;
  note?: string;
  lang?: string;
  copyLabels?: CopyPromptLabels;
}) {
  const run: RunResultData = RUN_RESULTS[id];
  title ??= labels.title;
  const { after, before, file, links } = run;
  return (
    <section className={r.result} aria-labelledby={`result-${id}`} id="result">
      <h2 id={`result-${id}`} className={r.title}>
        {title}
      </h2>
      <div className={r.body}>
        <div className={r.prompt}>
          <p className={r.label}>{labels.exactAsk}</p>
          <p className={r.promptText} lang={lang} dir={lang ? "ltr" : undefined}>
            {run.prompt}
          </p>
          <CopyPromptButton text={run.prompt} className={r.copy} {...(copyLabels ? { labels: copyLabels } : {})} />
        </div>

        {before && after?.length ? (
          <div className={r.flow}>
            <Shot image={before} />
            <span className={r.arrow} aria-hidden="true">
              →
            </span>
            <div className={r.outs}>
              {after.map((image) => (
                <Shot key={image.src} image={image} />
              ))}
            </div>
          </div>
        ) : null}

        {file ? (
          <figure className={r.file}>
            <figcaption className={r.fileHead}>
              <span className="ltr">{file.name}</span>
              <a href={file.href} target="_blank" rel="noopener">
                {labels.openFile}
              </a>
            </figcaption>
            <pre>{file.excerpt.join("\n")}</pre>
          </figure>
        ) : null}

        <p className={r.note}>
          {note ?? run.note}
          {links?.length ? (
            <>
              {" "}
              {links.map((link, i) => (
                <span key={link.href}>
                  {i > 0 ? " · " : null}
                  <a href={link.href} target="_blank" rel="noopener noreferrer">
                    {link.label}
                  </a>
                </span>
              ))}
            </>
          ) : null}
        </p>
      </div>
    </section>
  );
}
