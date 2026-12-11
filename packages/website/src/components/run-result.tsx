import { CopyPromptButton } from "@/components/copy-prompt-button";
import { RUN_RESULTS, type RunImage, type RunResult as RunResultData, type RunResultId } from "@/lib/run-results";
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
 * What a recorded run left behind (lib/run-results.ts): the exact prompt, then the real output.
 * `title` is the section heading; the page decides it so it reads in its own voice.
 */
export function RunResult({ id, title = "What it left you." }: { id: RunResultId; title?: string }) {
  const run: RunResultData = RUN_RESULTS[id];
  const { after, before, file, links } = run;
  return (
    <section className={r.result} aria-labelledby={`result-${id}`} id="result">
      <h2 id={`result-${id}`} className={r.title}>
        {title}
      </h2>
      <div className={r.body}>
        <div className={r.prompt}>
          <p className={r.label}>The exact ask</p>
          <p className={r.promptText}>{run.prompt}</p>
          <CopyPromptButton text={run.prompt} className={r.copy} />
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
              <span>{file.name}</span>
              <a href={file.href} target="_blank" rel="noopener">
                Open the whole file
              </a>
            </figcaption>
            <pre>{file.excerpt.join("\n")}</pre>
          </figure>
        ) : null}

        <p className={r.note}>
          {run.note}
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
