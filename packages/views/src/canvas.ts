export const CANVAS_OP = {
  circleFill: 1,
  circle: 2,
  rectFill: 3,
  rect: 4,
  ellipseFill: 5,
  ellipse: 6,
  line: 7,
  path: 8,
  poly: 9,
  text: 10,
  image: 11,
  save: 12,
  restore: 13,
  translate: 14,
  rotate: 15,
  scale: 16,
  alpha: 17,
  clear: 18,
} as const;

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
      case CANVAS_OP.circleFill:
        out.push(["circle", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, { fill: strAt(a[i++]!) }]);
        break;
      case CANVAS_OP.circle:
        out.push(["circle", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case CANVAS_OP.rectFill:
        out.push(["rect", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, { fill: strAt(a[i++]!) }]);
        break;
      case CANVAS_OP.rect:
        out.push(["rect", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case CANVAS_OP.ellipseFill:
        out.push(["ellipse", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, { fill: strAt(a[i++]!) }]);
        break;
      case CANVAS_OP.ellipse:
        out.push(["ellipse", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case CANVAS_OP.line:
        out.push(["line", a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case CANVAS_OP.path:
        out.push(["path", strAt(a[i++]!), styleAt(a[i++]!)]);
        break;
      case CANVAS_OP.poly: {
        const sIdx = a[i++]!;
        const count = a[i++]!;
        const pts: number[] = new Array(count);
        for (let j = 0; j < count; j++) pts[j] = a[i++]! * 0.01;
        out.push(["poly", pts, styleAt(sIdx)]);
        break;
      }
      case CANVAS_OP.text:
        out.push(["text", strAt(a[i++]!), a[i++]! * 0.01, a[i++]! * 0.01, styleAt(a[i++]!)]);
        break;
      case CANVAS_OP.image:
        out.push(["image", strAt(a[i++]!), a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01, a[i++]! * 0.01]);
        break;
      case CANVAS_OP.save:
        out.push(["save"]);
        break;
      case CANVAS_OP.restore:
        out.push(["restore"]);
        break;
      case CANVAS_OP.translate:
        out.push(["translate", a[i++]! * 0.01, a[i++]! * 0.01]);
        break;
      case CANVAS_OP.rotate:
        out.push(["rotate", a[i++]! * 0.001]);
        break;
      case CANVAS_OP.scale:
        out.push(["scale", a[i++]! * 0.001, a[i++]! * 0.001]);
        break;
      case CANVAS_OP.alpha:
        out.push(["alpha", a[i++]! * 0.001]);
        break;
      case CANVAS_OP.clear: {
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
