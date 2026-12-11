import { useEffect } from "react";
import { useChatComposer } from "@/context/use-chat-runtime";
import { installContextMenus } from "@/chat/context-menu";
import { registerSharedMenus, setContextMenuComposer } from "./menus";

export function ContextMenuHost() {
  const composer = useChatComposer();
  const { setChatContext, setSelectedText, requestFocus } = composer;

  useEffect(() => {
    installContextMenus();
    registerSharedMenus();
  }, []);

  useEffect(() => {
    setContextMenuComposer({
      setChatContext: (update) => setChatContext(update),
      quote: (text) => setSelectedText(text),
      focus: () => requestFocus?.(),
    });
    return () => setContextMenuComposer(null);
  }, [requestFocus, setChatContext, setSelectedText]);

  return null;
}
