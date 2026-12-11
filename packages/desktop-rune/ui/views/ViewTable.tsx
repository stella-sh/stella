// A view's `<Table>`: columns sized to their content (or `fr` shares of the free width), a sticky
// header, sorting on sortable columns, striping, and rows that press.
import { memo, useMemo, useState, type ReactNode } from "react";
import type { ViewChild, ViewNode } from "@stella/views/protocol";
import { TABLE_CELL_PAD_X, tableCellText, tableColumnWidths, tableColumns, tableLayout } from "@stella/views/format";
import { Icon, Icons } from "../kit";
import { font, fontSize, look, mix, useTokens, radius } from "../theme";
import type { Paint } from "./ViewRenderer";


// `localeCompare` with options builds a collator on every call, once per comparison of a sort.
const byText = new Intl.Collator(undefined, { numeric: true }).compare;
const BODY = look(fontSize.base, 400, { lh: 1.45 });
const HEAD = look(fontSize.sm, font.emphasisWeight, { lh: 1.4 });
const justify = (a?: string) => (a === "end" ? "end" : a === "center" ? "center" : "start");
const BORDER_BOTTOM: [number, number, number, number] = [0, 0, 1, 0];

type TableColumn = ReturnType<typeof tableColumns>[number];
type CellBox = { basis: number; grow: number } | { w: number | undefined };

const ViewTableRow = memo(function ViewTableRow({
  r,
  row,
  rowCells,
  formattedRow,
  columns,
  boxes,
  compactFlags,
  stripedFill,
  borderColor,
  hoverFill,
  pressFill,
  textColor,
  onRowPress,
  renderSlot,
}: {
  r: number;
  row: Record<string, unknown>;
  rowCells: (ViewChild[] | null)[] | null;
  formattedRow: string[];
  columns: readonly TableColumn[];
  boxes: readonly CellBox[];
  compactFlags: readonly boolean[];
  stripedFill: string | undefined;
  borderColor: string | undefined;
  hoverFill: string | undefined;
  pressFill: string | undefined;
  textColor: string | undefined;
  onRowPress?: (v: unknown) => void;
  renderSlot: (nodes: ViewChild[], key: string) => ReactNode;
}) {
  return (
    <row
      w="full"
      minW="fit"
      {...(stripedFill ? { fill: stripedFill } : {})}
      {...(borderColor ? { borderSides: BORDER_BOTTOM, border: borderColor } : {})}
      {...(onRowPress ? { onPress: () => onRowPress(r), cursor: "pointer", hoverFill, pressFill } : {})}
    >
      {columns.map((column, c) => {
        const custom = rowCells?.[c];
        return (
          <row key={column.key} {...boxes[c]} shrink={false} px={TABLE_CELL_PAD_X} py={8} justify={justify(column.align)} align="center">
            {custom ? (
              renderSlot(custom, `c${r}.${c}`)
            ) : (
              <text
                {...BODY}
                color={textColor}
                {...(column.align === "end" || typeof row[column.key] === "number" ? { features: "'tnum' 1" } : {})}
                textAlign={column.align ?? "start"}
                maxLines={compactFlags[c] ? 4 : 5}
                truncate
              >
                {formattedRow[c]}
              </text>
            )}
          </row>
        );
      })}
    </row>
  );
});

export function ViewTable({ id, node, paint, onRowPress, renderSlot }: { id: string; node: ViewNode; paint: Paint; onRowPress?: (v: unknown) => void; renderSlot: (nodes: ViewChild[], key: string) => ReactNode }) {
  const t = useTokens();
  const p = node.p ?? {};
  const columns = useMemo(() => tableColumns(p.columns), [p.columns]);
  const rows = (Array.isArray(p.rows) ? p.rows : []) as Record<string, unknown>[];
  const cells = (Array.isArray(p.cells) ? p.cells : null) as (ViewChild[] | null)[][] | null;
  const initial = p.sort && typeof p.sort === "object" ? (p.sort as { key: string; direction: "asc" | "desc" }) : null;
  const [sort, setSort] = useState(initial);

  const order = useMemo(() => {
    const index = rows.map((_, i) => i);
    if (!sort) return index;
    const dir = sort.direction === "desc" ? -1 : 1;
    return index.sort((a, b) => {
      const x = rows[a]?.[sort.key];
      const y = rows[b]?.[sort.key];
      if (typeof x === "number" && typeof y === "number") return (x - y) * dir;
      return byText(String(x ?? ""), String(y ?? "")) * dir;
    });
  }, [rows, sort]);

  // Short values (numbers, amounts, ranges with units) get the width to sit on one line. Spare width goes to fr
  // columns or the first text column; when the table is narrow, text columns wrap first, then short values.
  const [room, setRoom] = useState(0);
  const layout = useMemo(() => tableLayout(columns, rows, { head: fontSize.sm, body: fontSize.base }), [columns, rows]);
  const widths = useMemo(() => tableColumnWidths(layout, room), [layout, room]);
  // Until the table's width is measured (its first frame), growing columns take the spare width as flex items.
  const boxes = useMemo<CellBox[]>(
    () => layout.map((col, c) => (room === 0 && col.grow > 0 ? { basis: col.w, grow: col.grow } : { w: widths[c] })),
    [layout, widths, room],
  );
  const compactFlags = useMemo(() => layout.map((col) => col.compact), [layout]);
  const formattedRows = useMemo(
    () => rows.map((row) => columns.map((column, c) => tableCellText(row, column, layout[c]!.compact))),
    [rows, columns, layout],
  );
  const colors = useMemo(
    () => ({
      stripe: mix(t.c.foreground, 3, "transparent"),
      headHover: mix(t.c.foreground, 4, "transparent"),
      rowBorder: mix(t.c.border, 60, "transparent"),
      rowHover: mix(t.c.foreground, 4, "transparent"),
      rowPress: mix(t.c.foreground, 7, "transparent"),
      text: paint("text"),
    }),
    [t, paint],
  );
  const headFill = t.c.background;

  const header = (
    <row {...(p.maxHeight !== undefined ? { sticky: "top" as const, fill: headFill } : {})} borderSides={BORDER_BOTTOM} border={t.c.border} w="full" minW="fit">
      {columns.map((column, c) => {
        const active = sort?.key === column.key;
        const press = column.sortable
          ? () => setSort(active ? (sort!.direction === "asc" ? { key: column.key, direction: "desc" } : null) : { key: column.key, direction: "asc" })
          : undefined;
        return (
          <row key={column.key} {...boxes[c]} shrink={false} px={TABLE_CELL_PAD_X} py={8} gap={4} justify={justify(column.align)} {...(press ? { onPress: press, cursor: "pointer", hoverFill: colors.headHover } : {})}>
            <text {...HEAD} color={t.c.textWeak} nowrap>
              {column.title}
            </text>
            {active ? (
              <box rotate={sort!.direction === "asc" ? Math.PI : 0}>
                <Icon icon={Icons.stella.ChevronDown} size={12} color={t.c.textMuted} />
              </box>
            ) : null}
          </row>
        );
      })}
    </row>
  );

  return (
    <col id={id} w="full" onSize={(size) => setRoom(Math.floor(size.w))} scrollX {...(p.maxHeight !== undefined ? { maxH: p.maxHeight as number, scrollY: true } : {})} radius={radius.md} border={t.c.border} borderWidth={1} clip={radius.md}>
      <col minW="full" w="fit">
      {header}
      {order.map((r, position) => {
        const row = rows[r] ?? {};
        return (
          <ViewTableRow
            key={String(row.id ?? r)}
            r={r}
            row={row}
            rowCells={cells?.[r] ?? null}
            formattedRow={formattedRows[r]!}
            columns={columns}
            boxes={boxes}
            compactFlags={compactFlags}
            stripedFill={p.striped && position % 2 === 1 ? colors.stripe : undefined}
            borderColor={position < order.length - 1 ? colors.rowBorder : undefined}
            hoverFill={onRowPress ? colors.rowHover : undefined}
            pressFill={onRowPress ? colors.rowPress : undefined}
            textColor={colors.text}
            onRowPress={onRowPress}
            renderSlot={renderSlot}
          />
        );
      })}
      </col>
    </col>
  );
}
