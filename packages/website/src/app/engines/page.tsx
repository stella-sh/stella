import type { Metadata } from "next";
import { Finale } from "@/components/landing/closing";
import { PageShell } from "@/components/landing/page-shell";
import { PRICE_LINE } from "@/lib/answers";
import {
  ACESTEP,
  ENGINE_INDEX,
  ENGINES_PATH,
  GOMODEL_URL,
  H3_IMAGE,
  H3_VIDEO,
  IMAGESR2_BARS,
  IMAGESR2_LINKS,
  IMAGESR2_METHOD,
  IMAGESR2_PRESETS,
  IMAGESR2_REGISTRY,
  IMAGESR2_ROWS,
  KREA2,
  QWEN4_5090,
  QWEN4_HOLDS,
  QWEN4_METHOD,
  STATUS_LABEL,
  WAVE2_METHOD,
  WAVE2_TABLES,
  tally,
  type EngineStatus,
  type HeadToHeadTable,
} from "@/lib/engines";
import { websiteOpenGraph } from "@/lib/social-metadata";
import e from "./engines.module.css";

const TITLE = "Stella engines: local C++/CUDA inference";
const DESCRIPTION =
  "Standalone C++/CUDA engines for open models, built by the Stella team. stella-imagesr2 is public: 0.414 s vs 4.42 s for the official PyTorch BF16 pipeline on an RTX 5090. Five more are coming.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: ENGINES_PATH, types: { "text/markdown": `${ENGINES_PATH}.md` } },
  openGraph: websiteOpenGraph(ENGINES_PATH, { title: TITLE, description: DESCRIPTION }),
};

function Status({ status }: { status: EngineStatus }) {
  return (
    <span className={e.status} data-status={status}>
      {STATUS_LABEL[status]}
    </span>
  );
}

function EngineHead({
  id,
  name,
  what,
  facts,
}: {
  id: string;
  name: string;
  what: string;
  facts?: string;
}) {
  return (
    <header className={e.engineHead}>
      <h3 id={`${id}-title`} className={e.engineName}>
        {name}
      </h3>
      <p className={e.what}>{what}</p>
      {facts ? <p className={e.facts}>{facts}</p> : null}
    </header>
  );
}

function HeadToHeadTableView({ t, base = "ComfyUI" }: { t: HeadToHeadTable; base?: string }) {
  return (
    <div className={e.tableWrap}>
      <p className={e.unit}>
        {t.title ? <b>{t.title}</b> : null}
        {t.title ? " · " : null}
        {t.unit}
      </p>
      <table className={e.h2h}>
        <thead>
          <tr>
            <th scope="col">Card · precision</th>
            <th scope="col" data-us="">
              Stella
            </th>
            <th scope="col">{base}</th>
            <th scope="col">Stella is</th>
          </tr>
        </thead>
        <tbody>
          {t.rows.map((row) => (
            <tr key={row.card}>
              <th scope="row">
                {row.card}
                {row.baseNote ? <span className={e.baseNote}>vs {row.baseNote}</span> : null}
              </th>
              <td data-us="" data-col="Stella">
                <span className={e.sec}>{row.stella.s} s</span>
                <span className={e.gb}>{row.stella.gb} GB</span>
              </td>
              <td data-col={row.baseNote ? "Diffusers" : base}>
                <span className={e.sec}>{row.base.s} s</span>
                <span className={e.gb}>{row.base.gb} GB</span>
              </td>
              <td data-col="Stella is" data-result={row.result.win ? "win" : "loss"}>
                <span className={e.ratio}>{row.result.ratio}</span> {row.result.win ? "faster" : "slower"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className={e.note}>{t.note}</p>
    </div>
  );
}

export default function EnginesPage() {
  const t = tally(WAVE2_TABLES);
  const maxBar = Math.max(...IMAGESR2_BARS.map((b) => b.value));
  return (
    <PageShell
      closing={<Finale body="The AI assistant for your computer, from the team behind these engines." note={PRICE_LINE} />}
    >
      <section className={e.hero} data-tone="light" data-bg="#ffffff" aria-labelledby="engines-title">
        <h1 id="engines-title" className={e.title}>
          Stella engines
        </h1>
        <p className={e.lede}>
          Standalone C++/CUDA engines for open models, built by the Stella team. Every number is measured against a
          named baseline.
        </p>
      </section>

      <div className={e.flow} data-tone="light" data-bg="#ffffff">
        <section className={e.indexBlock} aria-label="All engines">
          <table className={e.index}>
            <thead>
              <tr>
                <th scope="col">Engine</th>
                <th scope="col">Model</th>
                <th scope="col">Runs on</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {ENGINE_INDEX.map((row) => (
                <tr key={row.id}>
                  <th scope="row">
                    <a href={`#${row.id}`}>{row.name}</a>
                    <span className={e.kind}>{row.kind}</span>
                  </th>
                  <td className={e.model}>{row.model}</td>
                  <td className={e.platforms}>{row.platforms ?? ""}</td>
                  <td>
                    <Status status={row.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className={e.board}>
            Every measured run, Stella&rsquo;s and everyone else&rsquo;s, is on{" "}
            <a href={GOMODEL_URL} target="_blank" rel="noopener">
              gomodel.ai
            </a>
            .
          </p>
        </section>

        <section id="imagesr2" className={e.block} aria-labelledby="imagesr2-title">
          <h2 className={e.group}>Public now</h2>
          <EngineHead
            id="imagesr2"
            name="stella-imagesr2"
            what="Upscaler for Kandinsky ImageSR 2.0, with the stock weights."
            facts="Linux and Windows · RTX 3090, 4090, 5090 and H100 from one binary"
          />
          <nav className={e.links} aria-label="stella-imagesr2 links">
            {IMAGESR2_LINKS.map((link) => (
              <a key={link.href} href={link.href} target="_blank" rel="noopener">
                {link.label}
              </a>
            ))}
            <span className={e.registry}>
              Comfy Registry <code>{IMAGESR2_REGISTRY}</code>
            </span>
          </nav>

          <div className={e.barsBlock}>
            <p className={e.unit}>
              <b>RTX 5090</b> · seconds per 2048² image
            </p>
            <ul className={e.bars}>
              {IMAGESR2_BARS.map((bar) => (
                <li key={bar.label} data-us={bar.us ? "" : undefined}>
                  <span className={e.barLabel}>{bar.label}</span>
                  <span className={e.barTrack} aria-hidden="true">
                    <span className={e.barFill} style={{ width: `${(bar.value / maxBar) * 100}%` }} />
                  </span>
                  <span className={e.barValue}>{bar.display}</span>
                </li>
              ))}
            </ul>
          </div>

          {(["RTX 5090", "RTX 4090"] as const).map((card) => (
            <div key={card} className={e.tableWrap}>
              <p className={e.unit}>
                <b>{card}</b> · seconds per image, speed-up over the official pipeline
              </p>
              <table className={e.sr}>
                <thead>
                  <tr>
                    <th scope="col">Pipeline</th>
                    <th scope="col">2048² image</th>
                    <th scope="col">4096² image</th>
                  </tr>
                </thead>
                <tbody>
                  {IMAGESR2_ROWS.filter((row) => row.card === card).map((row) => (
                    <tr key={row.pipeline} data-us={row.us ? "" : undefined}>
                      <th scope="row">{row.pipeline}</th>
                      <td>
                        <span className={e.sec}>{row.s2k}</span>
                        {row.x2k ? <span className={e.x}>{row.x2k}</span> : null}
                      </td>
                      <td>
                        <span className={e.sec}>{row.s4k}</span>
                        {row.x4k ? <span className={e.x}>{row.x4k}</span> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <div className={e.tableWrap}>
            <p className={e.note}>{IMAGESR2_PRESETS}</p>
            <p className={e.method}>{IMAGESR2_METHOD}</p>
          </div>
        </section>

        <section className={e.block} aria-labelledby="soon-title">
          <h2 id="soon-title" className={e.group}>
            Coming soon
          </h2>
          <p className={e.groupLede}>
            In private preview. Across the {t.total} same-card head-to-heads below, Stella is faster in {t.wins} and
            slower in {t.losses}.
          </p>
          <p className={e.method}>{WAVE2_METHOD}</p>

          <article id="krea2" className={e.engine} aria-labelledby="krea2-title">
            <EngineHead
              id="krea2"
              name="stella-krea2"
              what="Image generation for Krea 2 Turbo and Krea 2 Raw."
              facts="Linux and Windows · tested from 8 GB cards to the RTX 5090"
            />
            <HeadToHeadTableView t={KREA2} />
          </article>

          <article id="acestep" className={e.engine} aria-labelledby="acestep-title">
            <EngineHead
              id="acestep"
              name="stella-acestep"
              what="Music generation for ACE-Step 1.5 XL Turbo."
              facts="Linux and Windows"
            />
            <HeadToHeadTableView t={ACESTEP} />
          </article>

          <article id="h3" className={e.engine} aria-labelledby="h3-title">
            <EngineHead
              id="h3"
              name="stella-h3"
              what="Video and image generation for MiniMax H3 and H3 Image."
              facts="Linux and Windows"
            />
            <HeadToHeadTableView t={H3_VIDEO} />
            <HeadToHeadTableView t={H3_IMAGE} />
          </article>

          <article id="qwen4" className={e.engine} aria-labelledby="qwen4-title">
            <EngineHead
              id="qwen4"
              name="stella-qwen4"
              what="Language model engine for Qwen4-35B-A3B."
              facts="Linux, Windows and macOS (Metal)"
            />
            <dl className={e.holds}>
              {QWEN4_HOLDS.map((h) => (
                <div key={h.label}>
                  <dt>{h.label}</dt>
                  <dd>
                    <span className={e.holdValue}>{h.value}</span>
                    <span className={e.holdUnit}>{h.unit}</span>
                  </dd>
                  <dd className={e.holdDetail}>{h.detail}</dd>
                </div>
              ))}
            </dl>
            <div className={e.tableWrap}>
              <p className={e.unit}>
                <b>RTX 5090</b> · where Stella is behind
              </p>
              <table className={e.q4}>
                <thead>
                  <tr>
                    <th scope="col">
                      <span className={e.srOnly}>Measure</span>
                    </th>
                    <th scope="col" data-us="">
                      Stella
                    </th>
                    <th scope="col">Best published</th>
                    <th scope="col">
                      <span className={e.srOnly}>Result</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {QWEN4_5090.map((row) => (
                    <tr key={row.area}>
                      <th scope="row">{row.area}</th>
                      <td data-us="" data-col="Stella">
                        {row.us}
                      </td>
                      <td data-col="Best published">{row.them}</td>
                      <td data-result="loss">{row.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={e.method}>{QWEN4_METHOD}</p>
            </div>
          </article>

          <article id="ming-image" className={e.engine} aria-labelledby="ming-image-title">
            <EngineHead
              id="ming-image"
              name="stella-ming-image"
              what="Text-to-image for Ming-Image-0.2-Design. No public numbers yet."
            />
          </article>
        </section>
      </div>
    </PageShell>
  );
}