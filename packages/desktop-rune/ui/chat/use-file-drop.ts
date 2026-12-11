import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import { attachPathsToContext } from "./attach-paths";

type UseFileDropOptions = {
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  conversationId?: string | null;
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

export function useFileDrop({ setChatContext, conversationId, onDropText: takeText, disabled = false }: UseFileDropOptions): UseFileDropReturn {
  const [isDragOver, setIsDragOver] = useState(false);
  const takeTextRef = useRef(takeText);
  takeTextRef.current = takeText;
  const onDropHover = useCallback((over: boolean) => setIsDragOver(!disabled && over), [disabled]);
  const onDropFiles = useCallback(
    (paths: string[]) => {
      setIsDragOver(false);
      if (disabled || paths.length === 0) return;
      void attachPathsToContext(paths, setChatContext, { conversationId });
    },
    [disabled, setChatContext, conversationId],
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
