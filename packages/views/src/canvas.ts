export type CompactCanvasCommands = {
  $: 2;
  a: number[];
  p?: unknown[];
};

export function isCompactCanvasCommands(value: unknown): value is CompactCanvasCommands {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { $?: unknown }).$ === 2 &&
    Array.isArray((value as { a?: unknown }).a)
  );
}

const EMPTY_STYLE: Record<string, unknown> = {};

export function decodeCanvasCommands(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isCompactCanvasCommands(raw)) return [];
  const a = raw.a;
  const pool = Array.isArray(raw.p) ? raw.p : [];
  const styleAt = (idx: number) => (idx >= 0 && idx < pool.length && pool[idx] && typeof pool[idx] === "object" ? pool[idx] : EMPTY_STYLE);
  const strAt = (idx: number) => (idx >= 0 && idx < pool.length ? String(pool[idx] ?? "") : "");
  const len = a.length;
  const out: unknown[] = [];
  let i = 0;
  while (i < len) {
    const op = a[i++];
    switch (op) {
      case 1:
        out.push(["circle", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, { fill: strAt(a[i++]!) }]);
        break;
      case 2:
        out.push(["circle", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case 3:
        out.push(["rect", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, { fill: strAt(a[i++]!) }]);
        break;
      case 4:
        out.push(["rect", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case 5:
        out.push(["ellipse", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, { fill: strAt(a[i++]!) }]);
        break;
      case 6:
        out.push(["ellipse", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case 7:
        out.push(["line", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case 8:
        out.push(["path", strAt(a[i++]!), styleAt(a[i++]!)]);
        break;
      case 9: {
        const sIdx = a[i++]!;
        const count = a[i++]!;
        const pts: number[] = new Array(count);
        for (let j = 0; j < count; j++) pts[j] = a[i++]! * 0.01;
        out.push(["poly", pts, styleAt(sIdx)]);
        break;
      }
      case 10:
        out.push(["text", strAt(a[i++]!), a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case 11:
        out.push(["image", strAt(a[i++]!), a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01]);
        break;
      case 12:
        out.push(["save"]);
        break;
      case 13:
        out.push(["restore"]);
        break;
      case 14:
        out.push(["translate", a[i++]! * 0.01, a[i++]! * 0.01]);
        break;
      case 15:
        out.push(["rotate", a[i++]! * 0.001]);
        break;
      case 16:
        out.push(["scale", a[i++]! * 0.001, a[i++]! * 0.001]);
        break;
      case 17:
        out.push(["alpha", a[i++]! * 0.001]);
        break;
      case 18: {
        const idx = a[i++]!;
        out.push(["clear", idx >= 0 && idx < pool.length ? pool[idx] : null]);
        break;
      }
      default:
        return out;
    }
  }
  return out;
}
