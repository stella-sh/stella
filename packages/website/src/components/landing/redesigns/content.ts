import { useMemo } from "react";
import { useMessages } from "@/i18n/client";

/** The conversation every look redraws, in the page's language. */
export function useChat() {
  const chat = useMessages("landing").design.chat;
  const placeholder = useMessages("common").mock.doAnything;
  return useMemo(() => ({ ...chat, placeholder }), [chat, placeholder]);
}

/** Plain UI labels the looks draw, in the page's language. */
export function useSkinText() {
  return useMessages("landing").design.skin;
}

export type SkinProps = { t: number; w: number; h: number };
