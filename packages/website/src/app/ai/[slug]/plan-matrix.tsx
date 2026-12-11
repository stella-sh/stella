import { MATRIX_APPS, PLAN_MATRIX, PLAN_MATRIX_CHECKED, PLAN_MATRIX_CHECKED_ISO, PLAN_MATRIX_SOURCES } from "@/lib/plan-matrix";
import m from "./plan-matrix.module.css";

/** One paid AI plan in Stella, Claude Cowork, OpenClaw and Hermes Agent (lib/plan-matrix.ts). */
export function PlanMatrix() {
  return (
    <section className={m.matrix} id="one-plan" data-tone="light" data-bg="#ffffff" aria-labelledby="one-plan-title">
      <h2 id="one-plan-title" className={m.title}>
        One paid AI plan, four assistants.
      </h2>
      <p className={m.sub}>
        You pay for ChatGPT, Claude or Gemini. Here is how far that one plan goes in each.
      </p>
      <table className={m.table}>
        <thead>
          <tr>
            <th scope="col">
              <span className={m.srOnly}>With</span>
            </th>
            {MATRIX_APPS.map((app) => (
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
              {MATRIX_APPS.map((app) => (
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
        {PLAN_MATRIX_SOURCES.map((source, i) => (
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
