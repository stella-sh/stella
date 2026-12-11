import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import type { ViewChild, ViewNode } from "@stella/views/protocol";
import { TABLE_CELL_PAD_X, tableCellText, tableColumnWidths, tableColumns, tableLayout } from "@stella/views/format";
import { Icon, Icons } from "../kit";
import { font, fontSize, look, mix, useTokens, radius } from "../theme";
import { useViewViewportWidth, type Paint } from "./ViewRenderer";

// `localeCompare` with options builds a collator on every call, once per comparison of a sort.
const byText = new Intl.Collator(undefined, { numeric: true }).compare;
const BODY = look(fontSize.base, 400, { lh: 1.45 });
const HEAD = look(fontSize.sm, font.emphasisWeight, { lh: 1.4 });
const justify = (a?: string) => (a === "end" ? "end" : a === "center" ? "center" : "start");
const BORDER_BOTTOM: [number, number, number, number] = [0, 0, 1, 0];
const HEAD_CORNERS: [number, number, number, number] = [8, 8, 0, 0];
const LAST_ROW_CORNERS: [number, number, number, number] = [0, 0, 8, 8];
const VIRTUALIZE_THRESHOLD = 32;
const ROW_ESTIMATE = 37;
const TABLE_OVERSCAN: [number, number] = [8, 12];
const INITIAL_HYDRATE_END = 28;

type TableColumn = ReturnType<typeof tableColumns>[number];
type CellBox = { basis: number; grow: number } | { w: number | undefined };

const ViewTableRow = memo(function ViewTableRow({
  r,
  row,
  rowCells,
  columns,
  boxes,
  compactFlags,
  stripedFill,
  borderColor,
  last,
  hoverFill,
  pressFill,
  textColor,
  onRowPress,
  renderSlot,
}: {
  r: number;
  row: Record<string, unknown>;
  rowCells: (ViewChild[] | null)[] | null;
  columns: readonly TableColumn[];
  boxes: readonly CellBox[];
  compactFlags: readonly boolean[];
  stripedFill: string | undefined;
  borderColor: string | undefined;
  /** The table's last row, whose bottom corners round with the frame (which no longer clips). */
  last: boolean;
  hoverFill: string | undefined;
  pressFill: string | undefined;
  textColor: string | undefined;
  onRowPress?: (v: unknown) => void;
  renderSlot: (nodes: ViewChild[], key: string) => ReactNode;
}) {
  const handlePress = useCallback(() => {
    onRowPress?.(r);
  }, [onRowPress, r]);

  return (
    <row
      w="full"
      minW="fit"
      {...(last ? { corners: LAST_ROW_CORNERS } : {})}
      {...(stripedFill ? { fill: stripedFill } : {})}
      {...(borderColor ? { borderSides: BORDER_BOTTOM, border: borderColor } : {})}
      {...(onRowPress ? { onPress: handlePress, cursor: "pointer", hoverFill, pressFill } : {})}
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
                {tableCellText(row, column, compactFlags[c]!)}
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
  const viewportWidth = useViewViewportWidth();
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

  // Seed room from the enclosing ViewRoot viewport so full-width tables settle on frame 1 without a second layout pass.
  const [room, setRoom] = useState(() => (viewportWidth > 0 ? Math.max(0, Math.floor(viewportWidth - 2)) : 0));
  const onTableSize = useCallback((size: { w: number }) => {
    const next = Math.floor(size.w);
    setRoom((prev) => (prev === next ? prev : next));
  }, []);
  const layout = useMemo(() => tableLayout(columns, rows, { head: fontSize.sm, body: fontSize.base }), [columns, rows]);
  const widths = useMemo(() => tableColumnWidths(layout, room), [layout, room]);
  const boxes = useMemo<CellBox[]>(
    () => layout.map((col, c) => (room === 0 && col.grow > 0 ? { basis: col.w, grow: col.grow } : { w: widths[c] })),
    [layout, widths, room],
  );
  const compactFlags = useMemo(() => layout.map((col) => col.compact), [layout]);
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

  const totalW = widths.reduce((sum, w) => sum + w, 0);
  const scrollsX = room > 0 && totalW > room;
  const scrollsY = p.maxHeight !== undefined;
  const virtualized = order.length > VIRTUALIZE_THRESHOLD;
  const [windowRange, setWindowRange] = useState<{ first: number; last: number }>(() => ({
    first: 0,
    last: INITIAL_HYDRATE_END,
  }));
  const onVisibleRows = useCallback((visible: { first: number; last: number }) => {
    const first = Math.max(0, visible.first - TABLE_OVERSCAN[0]);
    const last = visible.last + TABLE_OVERSCAN[1];
    setWindowRange((prev) => (prev.first === first && prev.last === last ? prev : { first, last }));
  }, []);
  const placeholdersRef = useRef<Map<number, ReactNode>>(new Map());
  const placeholderFor = (position: number) => {
    let el = placeholdersRef.current.get(position);
    if (!el) placeholdersRef.current.set(position, (el = <box key={`~p${position}`} w="full" h={ROW_ESTIMATE} />));
    return el;
  };

  const header = (
  <row {...(scrollsY ? { sticky: "top" as const, fill: headFill, corners: HEAD_CORNERS } : {})} borderSides={BORDER_BOTTOM} border={t.c.border} w="full" minW="fit">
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

  const renderRow = (r: number, position: number) => {
    const row = rows[r] ?? {};
    const last = position === order.length - 1;
    return (
      <ViewTableRow
        key={String(row.id ?? r)}
        r={r}
        row={row}
        rowCells={cells?.[r] ?? null}
        columns={columns}
        boxes={boxes}
        compactFlags={compactFlags}
        stripedFill={p.striped && position % 2 === 1 ? colors.stripe : undefined}
        borderColor={!last ? colors.rowBorder : undefined}
        last={last}
        hoverFill={onRowPress ? colors.rowHover : undefined}
        pressFill={onRowPress ? colors.rowPress : undefined}
        textColor={colors.text}
        onRowPress={onRowPress}
        renderSlot={renderSlot}
      />
    );
  };

  return (
    // Avoid `clip={8}` on the table frame: a rounded clip allocates an offscreen `Rgba16Float`
    // isolated group every frame the table crosses the scroll viewport edge. Rectangular scissor
    // clipping (`clip={0}`) when the table actually scrolls + rounded row corners keeps crisp edges
    // at zero extra render passes.
    <col id={id} w="full" onSize={onTableSize} scrollX={scrollsX || undefined} {...(scrollsY ? { maxH: p.maxHeight as number, scrollY: true } : {})} radius={radius.md} border={t.c.border} borderWidth={1} clip={scrollsX || scrollsY ? 0 : undefined}>
      <col minW="full" w="fit">
        {header}
        {virtualized ? (
          <list w="full" estimate={ROW_ESTIMATE} overscan={TABLE_OVERSCAN} growth={false} onVisibleRows={onVisibleRows}>
            {order.map((r, position) =>
              position >= windowRange.first && position <= windowRange.last ? renderRow(r, position) : placeholderFor(position),
            )}
          </list>
        ) : (
          order.map((r, position) => renderRow(r, position))
        )}
      </col>
    </col>
  );
}
