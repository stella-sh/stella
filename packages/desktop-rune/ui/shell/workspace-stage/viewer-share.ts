import { useContext, useEffect, useSyncExternalStore } from "react";
import type { CanvasHtmlItem } from "@/shell/display/canvas-tab/canvas-items";
import type { DisplayFileSource } from "@/shared/hooks/display-file-source";
import { ViewerItemContext } from "@/shell/workspace-stage/viewer-item-context";

export type ViewerShareTarget = { kind: "canvas"; item: CanvasHtmlItem; source: DisplayFileSource | null } | { kind: "view"; filePath: string };

const targets = new Map<string, ViewerShareTarget[]>();
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useViewerShare = (id: string | null): ViewerShareTarget | null =>
  useSyncExternalStore(
    subscribe,
    () => (id ? (targets.get(id)?.at(-1) ?? null) : null),
    () => null,
  );

export const useRegisterViewerShare = (target: ViewerShareTarget | null): boolean => {
  const itemId = useContext(ViewerItemContext);
  useEffect(() => {
    if (!itemId || !target) return;
    targets.set(itemId, [...(targets.get(itemId) ?? []), target]);
    emit();
    return () => {
      const rest = (targets.get(itemId) ?? []).filter((entry) => entry !== target);
      if (rest.length) targets.set(itemId, rest);
      else targets.delete(itemId);
      emit();
    };
  }, [itemId, target]);
  return itemId !== null;
};
