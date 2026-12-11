import { useEffect } from "react";

export const useRuntimePrewarm = (composing: boolean): void => {
  useEffect(() => {
    if (composing) window.desktop?.piChat?.prewarm?.();
  }, [composing]);
};