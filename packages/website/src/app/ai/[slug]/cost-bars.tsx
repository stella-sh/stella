"use client";

import { useState } from "react";
import c from "./compare.module.css";

type Bar = { label: string; month: number; year: number };

const money = (n: number) => `$${n.toLocaleString("en-US")}`;

export function CostBars({ bars, note }: { bars: Bar[]; note: string }) {
  const [period, setPeriod] = useState<"month" | "year">("month");
  const max = Math.max(...bars.map((bar) => bar[period]), 1);
  return (
    <div className={c.cost}>
      <div className={c.toggle} role="group" aria-label="Show cost">
        {(["month", "year"] as const).map((p) => (
          <button key={p} type="button" aria-pressed={period === p} onClick={() => setPeriod(p)}>
            {p === "month" ? "A month" : "A year"}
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
              {bar[period] === 0 ? "$0 extra" : money(bar[period])}
            </span>
          </li>
        ))}
      </ul>
      <p className={c.costNote}>{note}</p>
    </div>
  );
}