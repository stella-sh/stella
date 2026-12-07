import { LinkedText } from "@/components/landing/linked-text";
import { fmt } from "@/i18n/format";
import type { Messages } from "@/i18n/server";
import type { AnswerPage } from "@/lib/answers";
import a from "./answer.module.css";

type AiMessages = Messages["ai"];

/** "A and B", "A, B and C": every column, for a cell that spans them all. */
const allColumns = (columns: string[], m: AiMessages): string =>
  columns.length > 1
    ? fmt(m.allColumns, { items: columns.slice(0, -1).join(m.listSeparator), last: columns[columns.length - 1] })
    : columns.join("");

export function AnswerTables({ page, m }: { page: AnswerPage; m: AiMessages }) {
  if (!page.tables?.length) return null;
  return (
    <section id="side-by-side" className={a.compare} data-tone="light" data-bg="#ffffff" aria-labelledby="tables-title">
      <h2 id="tables-title" className={a.sectionTitle}>
        {m.sideBySide}
      </h2>
      {page.tables.map((table) => (
        <div key={table.id} className={a.tableBlock}>
          <h3 id={table.id} className={a.tableTitle}>
            {table.title}
          </h3>
          <table className={a.table} data-wide={table.columns.length > 2 ? "" : undefined} aria-labelledby={table.id}>
            <thead>
              <tr>
                <th scope="col">
                  <span className={a.srOnly}>{m.feature}</span>
                </th>
                {table.columns.map((column, i) => (
                  <th key={column} scope="col" className={i === table.us ? a.us : undefined}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.label}>
                  <th scope="row">{row.label}</th>
                  {table.us === undefined && row.cells.length > 1 && row.cells.every((cell) => cell === row.cells[0]) ? (
                    <td colSpan={row.cells.length} data-col={allColumns(table.columns, m)}>
                      <LinkedText text={row.cells[0]} />
                    </td>
                  ) : (
                    row.cells.map((cell, i) => (
                      <td key={table.columns[i]} className={i === table.us ? a.us : undefined} data-col={table.columns[i]}>
                        <LinkedText text={cell} />
                      </td>
                    ))
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {table.note ? (
            <p className={a.tableNote}>
              <LinkedText text={table.note} />
            </p>
          ) : null}
        </div>
      ))}
      {page.picks?.length ? (
        <div className={a.pick} data-count={page.picks.length}>
          {page.picks.map((pick) => (
            <div key={pick.title}>
              <h3>{pick.title}</h3>
              <ul>
                {pick.items.map((item) => (
                  <li key={item}>
                    <LinkedText text={item} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      {page.checked ? (
        <p className={a.checked}>
          {page.checked}
          {page.sources?.length ? (
            <>
              {" "}{m.sourcesLabel}{" "}
              {page.sources.map((source, i) => (
                <span key={source.href}>
                  {i > 0 ? m.listSeparator : null}
                  <a href={source.href} target="_blank" rel="noopener noreferrer">
                    {source.label}
                  </a>
                </span>
              ))}
              {m.sourcesEnd}
            </>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}
