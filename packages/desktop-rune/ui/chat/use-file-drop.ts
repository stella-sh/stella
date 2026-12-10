import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import { attachPathsToContext } from "./attach-paths";

type UseFileDropOptions = {
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  onDropText?: (text: string) => void;
  disabled?: boolean;
};

export type RuneDropHandlers = {
  onDropFiles: (paths: string[]) => void;
  onDropText: (text: string) => void;
  onDropHover: (over: boolean) => void;
};

type UseFileDropReturn = {
  isDragOver: boolean;
  isWindowDragActive: boolean;
  dropHandlers: RuneDropHandlers;
};

const nameOf = (filePath: string) => filePath.split(/[\\/]/).pop()!.toLowerCase();
const sizeOf = (filePath: string): number | null => {
  try {
    return Bun.file(filePath).size;
  } catch {
    return null;
  }
};
/** The engine's own copy of a dragged file (Windows writes the virtual-file formats out under rune-drops). */
const isEngineCopy = (filePath: string) => /[\\/]rune-drops[\\/]/iu.test(filePath);

/**
 * On Windows, Explorer offers a drag both as real paths and as virtual files, and the engine hands over both: each file
 * once at its real path and once as its rune-drops copy. A copy whose real file (same name and size) is in the same drop goes.
 */
function withoutEngineCopies(paths: string[]): string[] {
  const real = paths.filter((p) => !isEngineCopy(p));
  if (real.length === paths.length) return paths;
  const realKeys = new Set(real.map((p) => `${nameOf(p)}\n${sizeOf(p)}`));
  return paths.filter((p) => !isEngineCopy(p) || !realKeys.has(`${nameOf(p)}\n${sizeOf(p)}`));
}

export function useFileDrop({ setChatContext, onDropText: takeText, disabled = false }: UseFileDropOptions): UseFileDropReturn {
  const [isDragOver, setIsDragOver] = useState(false);
  const takeTextRef = useRef(takeText);
  takeTextRef.current = takeText;
  const onDropHover = useCallback((over: boolean) => setIsDragOver(!disabled && over), [disabled]);
  const onDropFiles = useCallback(
    (paths: string[]) => {
      setIsDragOver(false);
      const unique = withoutEngineCopies([...new Set(paths)]);
      if (disabled || unique.length === 0) return;
      void attachPathsToContext(unique, setChatContext);
    },
    [disabled, setChatContext],
  );
  const onDropText = useCallback(
    (text: string) => {
      setIsDragOver(false);
      if (disabled || !text) return;
      takeTextRef.current?.(text);
    },
    [disabled],
  );
  return { isDragOver, isWindowDragActive: isDragOver, dropHandlers: { onDropFiles, onDropText, onDropHover } };
}
