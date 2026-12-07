import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Finale } from "@/components/landing/closing";
import { PageShell } from "@/components/landing/page-shell";
import e from "@/app/(site)/engines/engines.module.css";
import { isRtl, type Locale } from "@/i18n/config";
import { fmt, rich, type Params } from "@/i18n/format";
import { getMessages, localeAlternates, type Messages } from "@/i18n/server";
import {
  ACESTEP,
  COMFY_TABLES,
  ENGINE_INDEX,
  ENGINE_LINKS,
  ENGINES_PATH,
  GOMODEL_URL,
  LIBSTELLA_URL,
  H3_IMAGE,
  H3_VIDEO,
  IMAGESR2_BARS,
  IMAGESR2_METHOD_PARAMS,
  IMAGESR2_REGISTRY,
  IMAGESR2_ROWS,
  KREA2,
  MING,
  MOSS_NOTE_PARAMS,
  QWEN4_5090,
  QWEN4_FACTS_PARAMS,
  QWEN4_HOLDS,
  QWEN4_METHOD_PARAMS,
  qwen4Status,
  tally,
  type HeadToHeadTable,
} from "@/lib/engines";
import { websiteOpenGraph } from "@/lib/social-metadata";

type M = Messages["engines"];

/**
 * Measured figures ("3.36 s", "317.6 tok/s at 400 W", "38–62") are Latin text; on a
 * right-to-left page each one is wrapped in an LTR isolate so the bidi algorithm
 * can't reorder its parts. Left-to-right pages get the text untouched.
 */
type Iso = (value: string) => string;
const isolate = (locale: Locale): Iso => (isRtl(locale) ? (value) => `\u2066${value}\u2069` : (value) => value);
const isoParams = (iso: Iso, params?: Params): Params | undefined =>
  params && Object.fromEntries(Object.entries(params).map(([key, value]) => [key, iso(String(value))]));

const bold = { b: (chunks: ReactNode, key: string) => <b key={key}>{chunks}</b> };

const barDisplay = (pipeline: "official" | "fast") => IMAGESR2_BARS.find((bar) => bar.pipeline === pipeline)!.display;

export async function enginesMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).engines;
  const title = m.meta.title;
  const description = fmt(m.meta.description, { fast: barDisplay("fast"), official: barDisplay("official") });
  return {
    title: { absolute: title },
    description,
    alternates: localeAlternates(ENGINES_PATH, locale, { types: { "text/markdown": `${ENGINES_PATH}.md` } }),
    openGraph: websiteOpenGraph(ENGINES_PATH, { title, description }, locale),
  };
}

function EngineLinks({ m, id, name, registry }: { m: M; id: string; name: string; registry?: string }) {
  return (
    <nav className={e.links} aria-label={fmt(m.links.label, { name })}>
      {(ENGINE_LINKS[id] ?? []).map((link) => (
        <a key={link.href} href={link.href} target="_blank" rel="noopener">
          {m.links.kinds[link.kind]}
        </a>
      ))}
      {registry ? (
        <span className={e.registry}>
          {m.links.comfyRegistry} <code>{registry}</code>
        </span>
      ) : null}
    </nav>
  );
}

function EngineHead({ id, name, what, facts }: { id: string; name: string; what: string; facts?: string }) {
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

function HeadToHeadTableView({ m, iso, t, base = "ComfyUI" }: { m: M; iso: Iso; t: HeadToHeadTable; base?: string }) {
  const copy = m.comfy.tables[t.id];
  const title = t.title ? copy.title : "";
  return (
    <div className={e.tableWrap}>
      <p className={e.unit}>
        {title ? <b>{title}</b> : null}
        {title ? " · " : null}
        {fmt(copy.unit, isoParams(iso, t.unitParams))}
      </p>
      <table className={e.h2h}>
        <thead>
          <tr>
            <th scope="col">{m.table.cardPrecision}</th>
            <th scope="col" data-us="">
              Stella
            </th>
            <th scope="col">{base}</th>
            <th scope="col">{m.table.stellaIs}</th>
          </tr>
        </thead>
        <tbody>
          {t.rows.map((row) => (
            <tr key={row.card}>
              <th scope="row">
                {iso(row.card)}
                {row.altBase ? (
                  <span className={e.baseNote}>{fmt(m.table.versus, { baseline: copy.altBaseline })}</span>
                ) : null}
              </th>
              <td data-us="" data-col="Stella">
                <span className={e.sec}>{iso(`${row.stella.s} s`)}</span>
                <span className={e.gb}>{iso(`${row.stella.mem} ${t.mem}`)}</span>
              </td>
              <td data-col={row.altBase ? "Diffusers" : base}>
                <span className={e.sec}>{iso(`${row.base.s} s`)}</span>
                <span className={e.gb}>{iso(`${row.base.mem} ${t.mem}`)}</span>
              </td>
              <td data-col={m.table.stellaIs} data-result={row.result.win ? "win" : "loss"}>
                <span className={e.ratio}>{iso(row.result.ratio)}</span> {row.result.win ? m.table.faster : m.table.slower}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className={e.note}>{fmt(copy.note, isoParams(iso, t.noteParams))}</p>
    </div>
  );
}

export async function EnginesPage({ locale }: { locale: Locale }) {
  const all = await getMessages(locale);
  const m = all.engines;
  const iso = isolate(locale);
  const t = tally(COMFY_TABLES);
  const maxBar = Math.max(...IMAGESR2_BARS.map((b) => b.value));
  return (
    <PageShell closing={<Finale body={m.finaleBody} note={all.common.priceLine} />}>
      <section className={e.hero} data-tone="light" data-bg="#ffffff" aria-labelledby="engines-title">
        <h1 id="engines-title" className={e.title}>
          {m.hero.title}
        </h1>
        <p className={e.lede}>{m.hero.lede}</p>
      </section>

      <div className={e.flow} data-tone="light" data-bg="#ffffff">
        <section className={e.indexBlock} aria-label={m.index.label}>
          <table className={e.index}>
            <thead>
              <tr>
                <th scope="col">{m.index.engine}</th>
                <th scope="col">{m.index.model}</th>
                <th scope="col">{m.index.runsOn}</th>
                <th scope="col">{m.index.code}</th>
              </tr>
            </thead>
            <tbody>
              {ENGINE_INDEX.map((row) => (
                <tr key={row.id}>
                  <th scope="row">
                    <a href={`#${row.id}`}>{row.name}</a>
                    <span className={e.kind}>{m.index.rows[row.id]?.kind ?? row.kind}</span>
                  </th>
                  <td className={e.model}>{row.model}</td>
                  <td className={e.platforms}>{m.index.rows[row.id]?.platforms ?? row.platforms}</td>
                  <td className={e.code}>
                    <a href={row.code} target="_blank" rel="noopener" aria-label={fmt(m.index.onGitHub, { name: row.name })}>
                      GitHub
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className={e.board}>
            {rich(m.index.board, {
              link: (chunks, key) => (
                <a key={key} href={GOMODEL_URL} target="_blank" rel="noopener">
                  {chunks}
                </a>
              ),
            })}{" "}
            {rich(m.index.core, {
              link: (chunks, key) => (
                <a key={key} href={LIBSTELLA_URL} target="_blank" rel="noopener">
                  {chunks}
                </a>
              ),
            })}
          </p>
        </section>

        <section id="imagesr2" className={e.block} aria-labelledby="imagesr2-title">
          <h2 className={e.group}>{m.official.heading}</h2>
          <EngineHead id="imagesr2" name="stella-imagesr2" what={m.official.what} facts={m.official.facts} />
          <EngineLinks m={m} id="imagesr2" name="stella-imagesr2" registry={IMAGESR2_REGISTRY} />

          <div className={e.barsBlock}>
            <p className={e.unit}>{rich(m.official.barsUnit, bold, { card: "RTX 5090", size: "2048²" })}</p>
            <ul className={e.bars}>
              {IMAGESR2_BARS.map((bar) => (
                <li key={bar.pipeline} data-us={bar.us ? "" : undefined}>
                  <span className={e.barLabel}>{m.official.pipelines[bar.pipeline]}</span>
                  <span className={e.barTrack} aria-hidden="true">
                    <span className={e.barFill} style={{ width: `${(bar.value / maxBar) * 100}%` }} />
                  </span>
                  <span className={e.barValue}>{iso(bar.display)}</span>
                </li>
              ))}
            </ul>
          </div>

          {(["RTX 5090", "RTX 4090"] as const).map((card) => (
            <div key={card} className={e.tableWrap}>
              <p className={e.unit}>{rich(m.official.tableUnit, bold, { card })}</p>
              <table className={e.sr}>
                <thead>
                  <tr>
                    <th scope="col">{m.official.pipeline}</th>
                    <th scope="col">{fmt(m.official.imageSize, { size: "2048²" })}</th>
                    <th scope="col">{fmt(m.official.imageSize, { size: "4096²" })}</th>
                  </tr>
                </thead>
                <tbody>
                  {IMAGESR2_ROWS.filter((row) => row.card === card).map((row) => (
                    <tr key={row.pipeline} data-us={row.us ? "" : undefined}>
                      <th scope="row">{m.official.pipelines[row.pipeline]}</th>
                      <td>
                        <span className={e.sec}>{iso(row.s2k)}</span>
                        {row.x2k ? <span className={e.x}>{iso(row.x2k)}</span> : null}
                      </td>
                      <td>
                        <span className={e.sec}>{iso(row.s4k)}</span>
                        {row.x4k ? <span className={e.x}>{iso(row.x4k)}</span> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <div className={e.tableWrap}>
            <p className={e.note}>{m.official.presets}</p>
            <p className={e.method}>{fmt(m.official.method, isoParams(iso, IMAGESR2_METHOD_PARAMS))}</p>
          </div>
        </section>

        <section className={e.block} aria-labelledby="comfy-title">
          <h2 id="comfy-title" className={e.group}>
            {m.comfy.heading}
          </h2>
          <p className={e.groupLede}>
            {fmt(t.losses ? m.comfy.tally : m.comfy.tallyAll, { total: t.total, wins: t.wins, losses: t.losses })}
            {t.other ? ` ${m.comfy.otherBaseline}` : null}
          </p>
          <p className={e.method}>{m.comfy.method}</p>

          <article id="krea2" className={e.engine} aria-labelledby="krea2-title">
            <EngineHead id="krea2" name="stella-krea2" what={m.comfy.krea2.what} facts={m.comfy.krea2.facts} />
            <EngineLinks m={m} id="krea2" name="stella-krea2" />
            <HeadToHeadTableView m={m} iso={iso} t={KREA2} />
          </article>

          <article id="acestep" className={e.engine} aria-labelledby="acestep-title">
            <EngineHead id="acestep" name="stella-acestep" what={m.comfy.acestep.what} facts={m.comfy.acestep.facts} />
            <EngineLinks m={m} id="acestep" name="stella-acestep" />
            <HeadToHeadTableView m={m} iso={iso} t={ACESTEP} />
          </article>

          <article id="h3" className={e.engine} aria-labelledby="h3-title">
            <EngineHead id="h3" name="stella-h3" what={m.comfy.h3.what} facts={m.comfy.h3.facts} />
            <EngineLinks m={m} id="h3" name="stella-h3" />
            <HeadToHeadTableView m={m} iso={iso} t={H3_VIDEO} />
            <HeadToHeadTableView m={m} iso={iso} t={H3_IMAGE} />
          </article>

          <article id="ming-image" className={e.engine} aria-labelledby="ming-image-title">
            <EngineHead id="ming-image" name="stella-ming-image" what={m.comfy.ming.what} facts={m.comfy.ming.facts} />
            <EngineLinks m={m} id="ming-image" name="stella-ming-image" />
            <HeadToHeadTableView m={m} iso={iso} t={MING} />
          </article>

          <article id="moss-image" className={e.engine} aria-labelledby="moss-image-title">
            <EngineHead id="moss-image" name="stella-moss-image" what={m.comfy.moss.what} facts={m.comfy.moss.facts} />
            <EngineLinks m={m} id="moss-image" name="stella-moss-image" />
            <p className={e.note}>{fmt(m.comfy.moss.note, isoParams(iso, MOSS_NOTE_PARAMS))}</p>
          </article>
        </section>

        <section className={e.block} aria-labelledby="llm-title">
          <h2 id="llm-title" className={e.group}>
            {m.llm.heading}
          </h2>

          <article id="qwen4" className={e.engine} aria-labelledby="qwen4-title">
            <EngineHead id="qwen4" name="stella-qwen4" what={m.llm.what} facts={fmt(m.llm.facts, isoParams(iso, QWEN4_FACTS_PARAMS))} />
            <EngineLinks m={m} id="qwen4" name="stella-qwen4" />
            <dl className={e.holds}>
              {QWEN4_HOLDS.map((h, i) => {
                const copy = m.llm.holds[i] ?? h;
                return (
                  <div key={h.value}>
                    <dt>{fmt(copy.label, isoParams(iso, h.labelParams))}</dt>
                    <dd>
                      <span className={e.holdValue}>{iso(h.value)}</span>
                      <span className={e.holdUnit}>{h.unit}</span>
                    </dd>
                    <dd className={e.holdDetail}>{fmt(copy.detail, isoParams(iso, h.detailParams))}</dd>
                  </div>
                );
              })}
            </dl>
            <div className={e.tableWrap}>
              <p className={e.unit}>{rich(m.llm.tableUnit, bold, { card: "RTX 5090" })}</p>
              <table className={e.q4}>
                <thead>
                  <tr>
                    <th scope="col">
                      <span className={e.srOnly}>{m.llm.measure}</span>
                    </th>
                    <th scope="col" data-us="">
                      Stella
                    </th>
                    <th scope="col">{m.llm.bestPublished}</th>
                    <th scope="col">
                      <span className={e.srOnly}>{m.llm.result}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {QWEN4_5090.map((row, i) => (
                    <tr key={i}>
                      <th scope="row">{fmt(m.llm.areas[i] ?? row.area, isoParams(iso, row.areaParams))}</th>
                      <td data-us="" data-col="Stella">
                        {iso(row.us)}
                      </td>
                      <td data-col={m.llm.bestPublished}>{iso(row.them)}</td>
                      <td data-result={row.result}>{qwen4Status({ ...row, margin: row.margin && iso(row.margin) }, m.llm.status)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={e.note}>{m.llm.exact}</p>
              <p className={e.method}>{fmt(m.llm.method, isoParams(iso, QWEN4_METHOD_PARAMS))}</p>
            </div>
          </article>
        </section>
      </div>
    </PageShell>
  );
}