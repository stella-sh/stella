import type { Locale } from "@/i18n/config";
import { rich } from "@/i18n/format";
import { en as english } from "@/i18n/messages/en";
import type { Messages } from "@/i18n/server";
import { longDate, overlayText } from "@/lib/answers-i18n";
import { MATRIX_APPS, type MatrixApp, PLAN_MATRIX, PLAN_MATRIX_CHECKED, PLAN_MATRIX_CHECKED_ISO, PLAN_MATRIX_SOURCES } from "@/lib/plan-matrix";
import m from "./plan-matrix.module.css";

export function PlanMatrix({
  apps,
  title,
  m: messages,
  locale,
}: {
  apps?: MatrixApp[];
  title?: string;
  m: Messages["ai"];
  locale: Locale;
}) {
  const t = messages.planMatrix;
  const en = locale === "en";
  const rows = en ? PLAN_MATRIX : overlayText(PLAN_MATRIX, t.rows, locale);
  const sourceText = en ? PLAN_MATRIX_SOURCES : overlayText(PLAN_MATRIX_SOURCES, t.sources, locale);
  const shown = apps ? MATRIX_APPS.filter((app) => apps.includes(app.id)) : MATRIX_APPS;
  const hidden = MATRIX_APPS.filter((app) => !shown.includes(app));
  // Which sources apply is decided on the English labels; the translated label is shown.
  const sources = PLAN_MATRIX_SOURCES.map((source, i) => ({ href: source.href, english: source.label, label: sourceText[i]?.label ?? source.label })).filter(
    (source) => !hidden.some((app) => source.english.startsWith(app.id === "cowork" ? "Claude:" : app.name.split(" ")[0])),
  );
  // The date is written the language's way once the sentence around it is translated.
  const date = en || t.checked === english.ai.planMatrix.checked ? PLAN_MATRIX_CHECKED : longDate(PLAN_MATRIX_CHECKED_ISO, locale);
  return (
    <section className={m.matrix} id="one-plan" data-tone="light" data-bg="#ffffff" aria-labelledby="one-plan-title">
      <h2 id="one-plan-title" className={m.title}>
        {title ?? t.title}
      </h2>
      {apps ? null : <p className={m.sub}>{t.sub}</p>}
      <table className={m.table} data-few={apps ? "" : undefined}>
        <thead>
          <tr>
            <th scope="col">
              <span className={m.srOnly}>{t.with}</span>
            </th>
            {shown.map((app) => (
              <th key={app.id} scope="col" data-us={app.id === "stella" ? "" : undefined}>
                {app.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              {shown.map((app) => (
                <td key={app.id} data-col={app.name} data-us={app.id === "stella" ? "" : undefined}>
                  {row.cells[app.id]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={m.checked}>
        {rich(t.checked, { time: (chunks, key) => <time key={key} dateTime={PLAN_MATRIX_CHECKED_ISO}>{chunks}</time> }, { date })}
        {" "}
        {messages.sourcesLabel}{" "}
        {sources.map((source, i) => (
          <span key={source.href}>
            {i > 0 ? messages.listSeparator : null}
            <a href={source.href} target="_blank" rel="noopener noreferrer">
              {source.label}
            </a>
          </span>
        ))}
        {messages.sourcesEnd}
      </p>
    </section>
  );
}
