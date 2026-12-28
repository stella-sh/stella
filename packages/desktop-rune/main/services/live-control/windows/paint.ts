import type { LiveRect } from '@stella/contracts/desktop/live-control';
import type { SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';

/** Paint's canvas and current tool are announced on a non-actionable group.
 * The flat numbered list otherwise drops that group and the palette hierarchy. */
export function paintSurface(app: string | null | undefined, nodes: SnapshotNode[]) {
  if (app?.toLowerCase() !== 'mspaint') return null;
  const all: SnapshotNode[] = [];
  const visit = (node: SnapshotNode) => {
    all.push(node);
    node.children.forEach(visit);
  };
  nodes.forEach(visit);
  const image = all.find((n) => n.identifier === 'image' && n.role === 'AXGroup');
  const viewport = all.find((n) => n.identifier === 'scrollViewer')?.frame;
  if (!image?.frame || !viewport) return null;
  const x = Math.max(viewport.x, image.frame.x);
  const y = Math.max(viewport.y, image.frame.y);
  const width = Math.min(viewport.x + viewport.width, image.frame.x + image.frame.width) - x;
  const height = Math.min(viewport.y + viewport.height, image.frame.y + image.frame.height) - y;
  if (width <= 0 || height <= 0) return null;
  const tools = all.find((n) => n.children.some((c) => c.identifier === 'PencilTool'))?.children ?? [];
  const palette = all.find((n) => n.children.filter((c) => c.role === 'AXRadioButton').length === 2 && n.children.some((c) => c.role === 'AXList'));
  const slots = palette?.children.filter((c) => c.role === 'AXRadioButton') ?? [];
  const swatches = palette?.children.find((c) => c.role === 'AXList')?.children ?? [];
  return { rect: { x, y, width, height }, title: image.title, tools, slots, swatches };
}

export const insideCanvas = (rect: LiveRect, p: { x: number; y: number }) =>
  p.x > rect.x && p.x < rect.x + rect.width && p.y > rect.y && p.y < rect.y + rect.height;

/** Only stable, numbered choices on the ribbon may precede a named canvas
 * point. A menu, dialog or other action still ends the batch as before. */
export function paintChoice(paint: ReturnType<typeof paintSurface> | undefined, ref: string) {
  if (!paint || !ref) return null;
  const tool = paint.tools.find(n => n.ref === ref && n.role === 'AXSwitch');
  if (tool) return { kind: 'tool', name: tool.title } as const;
  const slot = paint.slots.findIndex(n => n.ref === ref);
  if (slot >= 0) return { kind: 'slot', slot } as const;
  const swatch = paint.swatches.find(n => n.ref === ref);
  if (swatch?.title) return { kind: 'swatch', name: swatch.title } as const;
  return null;
}

/** UIA Invoke acknowledges dispatch, not selection. Read back the actual state
 * before a following press can put the wrong tool or color onto the drawing. */
export function selected(paint: ReturnType<typeof paintSurface>, choice: NonNullable<ReturnType<typeof paintChoice>>) {
  if (!paint) return false;
  if (choice.kind === 'tool') return paint.tools.some(n => n.title === choice.name && n.value === '1');
  if (choice.kind === 'slot') return paint.slots[choice.slot]?.selected === true;
  return paint.slots.some(n => n.selected && n.title?.split(':').at(-1)?.trim() === choice.name);
}