import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { TextProps } from "../rune";
import { useUsage } from "./usage.styles";

export type UsageColumn = { head: string; end?: boolean; cells: ReactNode[] };

const EMPTY_WIDTHS: (number | undefined)[] = [];

/**
 * desktop-ui's `.usage-table`: an auto-layout, border-collapsed HTML table at 100% width. Columns take their
 * content width and share any extra width in proportion to it; past the panel's width the table scrolls.
 */
export function UsageTable({ columns, rows, rowContentH, measureKey = "" }: { columns: UsageColumn[]; rows: number; rowContentH: number; measureKey?: string }) {
  const s = useUsage();
  const colCount = columns.length;
  const columnHeadsKey = columns.map((column) => column.head).join("\0");
  const effectiveKey = `${measureKey}|${rows}|${columnHeadsKey}`;
  const [measured, setMeasured] = useState<{ key: string; widths: (number | undefined)[] }>({
    key: effectiveKey,
    widths: EMPTY_WIDTHS,
  });
  const pendingRef = useRef<{ key: string; widths: (number | undefined)[] }>({
    key: effectiveKey,
    widths: [],
  });
  const flushScheduledRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (pendingRef.current.key !== effectiveKey) {
    pendingRef.current = { key: effectiveKey, widths: [] };
    flushScheduledRef.current = false;
  }

  const widths = measured.key === effectiveKey ? measured.widths : EMPTY_WIDTHS;
  const headH = (s.usageTableHeadText.lineHeight as number) + 20.5;
  const rowH = (last: boolean) => rowContentH + (last ? 20.5 : 21);

  const measure = useCallback(
    (key: string, index: number, w: number) => {
      const pending = pendingRef.current;
      if (pending.key !== key) return;
      if (pending.widths[index] !== undefined) return;
      pending.widths[index] = w;
      if (flushScheduledRef.current) return;
      flushScheduledRef.current = true;
      queueMicrotask(() => {
        flushScheduledRef.current = false;
        if (!mountedRef.current) return;
        const currentPending = pendingRef.current;
        if (currentPending.key !== key) return;
        const snapshot = currentPending.widths.slice(0, colCount);
        setMeasured((prev) => {
          if (
            prev.key === key &&
            prev.widths.length === snapshot.length &&
            prev.widths.every((val, i) => val === snapshot[i])
          ) {
            return prev;
          }
          return { key, widths: snapshot };
        });
      });
    },
    [colCount],
  );

  return (
    <col {...s.usageTableScroll}>
      <row minW="full" align="start">
        <col absolute={{ left: 0, top: 0, right: 0 }}>
          <row w="full" h={headH} {...s.usageTableLine} />
          {Array.from({ length: rows }, (_, i) => (
            <row key={i} w="full" h={rowH(i === rows - 1)} {...(i === rows - 1 ? null : s.usageTableLine)} {...s.usageTableRowHover} />
          ))}
        </col>
        {columns.map((column, index) => {
          const natural = widths[index];
          const edge = { ...(index === 0 ? { pl: 0 } : null), ...(index === columns.length - 1 ? { pr: 0 } : null) };
          return (
            <col
              key={column.head}
              w={natural}
              grow={natural ?? 0}
              shrink={false}
              onSize={natural === undefined ? (r) => measure(effectiveKey, index, r.w) : undefined}
              align={column.end ? "end" : "start"}
            >
              <col h={headH} {...s.usageTableHead} {...edge} align={column.end ? "end" : "start"}>
                <text {...s.usageTableHeadText}>{column.head}</text>
              </col>
              {column.cells.map((cell, row) => (
                <col key={row} h={rowH(row === rows - 1)} {...s.usageTableCell} {...edge} align={column.end ? "end" : "start"}>
                  {cell}
                </col>
              ))}
            </col>
          );
        })}
      </row>
    </col>
  );
}

/** A table cell's plain text: the table's tabular figures. */
export function UsageCellText({ children, ...style }: { children: string | number } & Omit<TextProps, "children">) {
  const s = useUsage();
  return (
    <text {...s.usageTableCellText} {...style}>
      {String(children)}
    </text>
  );
}

/** desktop-ui's `.usage-panel` with its heading: a title, and an optional description, over the panel's content. */
export function UsagePanel({ title, description, afterSummary = false, children }: { title: string; description?: string; afterSummary?: boolean; children: ReactNode }) {
  const s = useUsage();
  return (
    <col {...s.usagePanel} {...(afterSummary ? s.usagePanelAfterSummary : null)}>
      <row {...s.usagePanelHeading}>
        <col shrink minW={0}>
          <text role="heading" {...s.usagePanelTitle}>{title}</text>
          {description ? <text {...s.usagePanelDescription}>{description}</text> : null}
        </col>
      </row>
      {children}
    </col>
  );
}
