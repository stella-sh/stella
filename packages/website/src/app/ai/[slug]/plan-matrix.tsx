import { MATRIX_APPS, type MatrixApp, PLAN_MATRIX, PLAN_MATRIX_CHECKED, PLAN_MATRIX_CHECKED_ISO, PLAN_MATRIX_SOURCES } from "@/lib/plan-matrix";
import m from "./plan-matrix.module.css";

export function PlanMatrix({ apps, title }: { apps?: MatrixApp[]; title?: string } = {}) {
  const shown = apps ? MATRIX_APPS.filter((app) => apps.includes(app.id)) : MATRIX_APPS;
  const hidden = MATRIX_APPS.filter((app) => !shown.includes(app));
  const sources = PLAN_MATRIX_SOURCES.filter((source) => !hidden.some((app) => source.label.startsWith(app.id === "cowork" ? "Claude:" : app.name.split(" ")[0])));
  return (
    <section className={m.matrix} id="one-plan" data-tone="light" data-bg="#ffffff" aria-labelledby="one-plan-title">
      <h2 id="one-plan-title" className={m.title}>
        {title ?? "One paid AI plan, four assistants."}
      </h2>
      {apps ? null : (
        <p className={m.sub}>You pay for ChatGPT, Claude or Gemini. Here is how far that one plan goes in each.</p>
      )}
      <table className={m.table} data-few={apps ? "" : undefined}>
        <thead>
          <tr>
            <th scope="col">
              <span className={m.srOnly}>With</span>
            </th>
            {shown.map((app) => (
              <th key={app.id} scope="col" data-us={app.id === "stella" ? "" : undefined}>
                {app.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {PLAN_MATRIX.map((row) => (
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
        Checked on <time dateTime={PLAN_MATRIX_CHECKED_ISO}>{PLAN_MATRIX_CHECKED}</time> against each product’s own docs.
        Sources:{" "}
        {sources.map((source, i) => (
          <span key={source.href}>
            {i > 0 ? ", " : null}
            <a href={source.href} target="_blank" rel="noopener noreferrer">
              {source.label}
            </a>
          </span>
        ))}
        .
      </p>
    </section>
  );
}
