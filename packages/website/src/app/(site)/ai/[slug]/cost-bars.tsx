"use client";

import { useState } from "react";
import { fmt } from "@/i18n/format";
import c from "./compare.module.css";

type Bar = { label: string; month: number; year: number };

export type CostBarLabels = { show: string; month: string; year: string; extra: string };

/** US dollars as the page's language writes them; English keeps "$2,000". */
const money = (n: number, locale: string) =>
  locale === "en"
    ? `$${n.toLocaleString("en-US")}`
    : new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);

export function CostBars({ bars, note, labels, locale }: { bars: Bar[]; note: string; labels: CostBarLabels; locale: string }) {
  const [period, setPeriod] = useState<"month" | "year">("month");
  const max = Math.max(...bars.map((bar) => bar[period]), 1);
  return (
    <div className={c.cost}>
      <div className={c.toggle} role="group" aria-label={labels.show}>
        {(["month", "year"] as const).map((p) => (
          <button key={p} type="button" aria-pressed={period === p} onClick={() => setPeriod(p)}>
            {p === "month" ? labels.month : labels.year}
          </button>
        ))}
      </div>
      <ul className={c.bars}>
        {bars.map((bar, i) => (
          <li key={bar.label} data-us={i === 0 ? "" : undefined}>
            <span className={c.barLabel}>{bar.label}</span>
            <span className={c.barTrack}>
              <span className={c.barFill} style={{ width: `${(bar[period] / max) * 100}%` }} />
            </span>
            <span className={c.barValue}>
              {bar[period] === 0 ? fmt(labels.extra, { amount: money(0, locale) }) : money(bar[period], locale)}
            </span>
          </li>
        ))}
      </ul>
      <p className={c.costNote}>{note}</p>
    </div>
  );
}
