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

/** A second delivery of the same files within this long is one drop arriving twice. */
const REPEAT_DROP_MS = 1500;

export function useFileDrop({ setChatContext, onDropText: takeText, disabled = false }: UseFileDropOptions): UseFileDropReturn {
  const [isDragOver, setIsDragOver] = useState(false);
  const takeTextRef = useRef(takeText);
  takeTextRef.current = takeText;
  const onDropHover = useCallback((over: boolean) => setIsDragOver(!disabled && over), [disabled]);
  const lastDropRef = useRef<{ key: string; at: number } | null>(null);
  const onDropFiles = useCallback(
    (paths: string[]) => {
      setIsDragOver(false);
      const unique = [...new Set(paths)];
      if (disabled || unique.length === 0) return;
      // The Windows engine can hand one drop over twice; the same files again this soon is that, not a second drop by hand.
      const key = [...unique].sort().join("\n");
      const now = Date.now();
      if (lastDropRef.current && lastDropRef.current.key === key && now - lastDropRef.current.at < REPEAT_DROP_MS) return;
      lastDropRef.current = { key, at: now };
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
