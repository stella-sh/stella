import { memo, useCallback, useRef, useState, type ReactElement, type ReactNode } from "react";

const BUFFER = 8;
const INITIAL = 24;
const WINDOW_ABOVE = 24;

const WindowRow = memo(function WindowRow({ child, pb }: { child: ReactElement; pb: number }) {
  return (
    <col w="full" pb={pb}>
      {child}
    </col>
  );
});

/** Rune lays out only the visible list rows. Keep the corresponding React subtrees windowed too. */
export function LibraryRows({ children, height, gap }: { children: ReactElement[]; height: number; gap: number }) {
  const [range, setRange] = useState({ first: 0, end: INITIAL });
  const placeholders = useRef<{ sig: string; map: Map<string | number, ReactNode> }>({ sig: "", map: new Map() });
  const count = children.length;
  const sig = `${height}:${gap}:${count}`;
  if (placeholders.current.sig !== sig) placeholders.current = { sig, map: new Map() };
  const reveal = useCallback(({ first, last }: { first: number; last: number }) => {
    setRange((cur) => {
      if ((cur.first === 0 || first - cur.first >= BUFFER / 2) && (cur.end >= count || cur.end - last > BUFFER / 2)) return cur;
      return { first: Math.max(0, first - BUFFER), end: Math.min(count, last + 1 + BUFFER) };
    });
  }, [count]);
  if (count <= WINDOW_ABOVE) return children;
  const first = Math.min(range.first, count);
  const end = Math.min(Math.max(range.end, first), count);
  const map = placeholders.current.map;
  const items = new Array<ReactNode>(count);
  for (let i = 0; i < count; i++) {
    const child = children[i]!;
    const key = child.key ?? i;
    const after = i + 1 < count ? gap : 0;
    if (i >= first && i < end) {
      items[i] = <WindowRow key={key} child={child} pb={after} />;
    } else {
      let ph = map.get(key);
      if (!ph) {
        ph = <col key={key} w="full" h={height + after} />;
        map.set(key, ph);
      }
      items[i] = ph;
    }
  }
  return (
    <list w="full" estimate={height + gap} overscan={[4, 6]} growth={false} onVisibleRows={reveal}>
      {items}
    </list>
  );
}
