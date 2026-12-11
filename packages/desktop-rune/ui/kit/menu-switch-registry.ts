export const menuAnchors = new Map<string, number>();
const menuTriggerPresses = new Map<string, Array<{ current: () => void }>>();

export function menuTriggerPress(id: string): { current: () => void } | undefined {
  const stack = menuTriggerPresses.get(id);
  return stack?.[stack.length - 1];
}

export function addMenuAnchor(id: string): () => void {
  menuAnchors.set(id, (menuAnchors.get(id) ?? 0) + 1);
  return () => {
    const n = (menuAnchors.get(id) ?? 1) - 1;
    if (n <= 0) {
      menuAnchors.delete(id);
      lastTriggerRects.delete(id);
    } else menuAnchors.set(id, n);
  };
}

export function addMenuTriggerPress(id: string, holder: { current: () => void }): () => void {
  const stack = menuTriggerPresses.get(id) ?? [];
  stack.push(holder);
  menuTriggerPresses.set(id, stack);
  return () => {
    const at = stack.lastIndexOf(holder);
    if (at >= 0) stack.splice(at, 1);
    if (!stack.length && menuTriggerPresses.get(id) === stack) menuTriggerPresses.delete(id);
  };
}

export function switchableTriggers(self: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of menuAnchors.keys()) if (!self.includes(id) && menuTriggerPresses.has(id)) out.push(id);
  return out;
}

export const lastTriggerRects = new Map<string, { x: number; y: number; w: number; h: number }>();
