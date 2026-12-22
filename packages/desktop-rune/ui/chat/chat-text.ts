import { createContext, useContext } from "react";
import { CHAT_TEXT, CHAT_TEXT_COMPACT, type ChatText } from "../kit";
import { onPhone } from "../shell/phone";
import { radius, fontSize } from "@/theme";

export const CHAT_TEXT_LOOK = {
  size: CHAT_TEXT.size,
  weight: CHAT_TEXT.weight,
  lineHeight: Math.round(CHAT_TEXT.size * CHAT_TEXT.lineHeight * 100) / 100,
  tracking: 0,
};

export const CHAT_LINE = CHAT_TEXT_LOOK.lineHeight;

export const BUBBLE_FEATURES = "'kern' 0, 'liga' 0, 'clig' 0, 'dlig' 0, 'hlig' 0, 'calt' 0";

export const ChatTextColor = createContext<string | null>(null);
export const useChatTextColor = (fallback: string) => useContext(ChatTextColor) ?? fallback;

export type ChatVariant = "full" | "sidebar";
export const ChatVariantContext = createContext<ChatVariant>("full");

export type ChatSurfaceLook = {
  text: typeof CHAT_TEXT_LOOK;
  line: number;
  markdown: ChatText;
  user: { radius: number; maxW: `${number}%`; py: number; px: number };
  assistant: { radius: number; maxW: `${number}%`; py: number; px: number };
};

const STREAMDOWN_BOLD = 600;

export const CHAT_TABLE_HEADER_WEIGHT = 500;

const textLook = (text: ChatText) => ({ size: text.size, weight: text.weight, lineHeight: Math.round(text.size * text.lineHeight * 100) / 100, tracking: 0 });

const FULL_LOOK: ChatSurfaceLook = {
  text: CHAT_TEXT_LOOK,
  line: CHAT_LINE,
  markdown: { ...CHAT_TEXT, strongWeight: STREAMDOWN_BOLD },
  user: { radius: radius["3xl"], maxW: "85%", py: 5 + 1, px: 12 + 1 },
  assistant: { radius: radius["3xl"], maxW: "85%", py: 8, px: 14 },
};

const SIDEBAR_LOOK: ChatSurfaceLook = {
  text: textLook(CHAT_TEXT_COMPACT),
  line: textLook(CHAT_TEXT_COMPACT).lineHeight,
  markdown: { ...CHAT_TEXT_COMPACT, strongWeight: STREAMDOWN_BOLD },
  user: { radius: radius["2xl"], maxW: "88%", py: 5 + 1, px: 12 + 1 },
  assistant: { radius: radius["2xl"], maxW: "85%", py: 6, px: 12 },
};

/** packages/mobile's chat (MessageRow, AssistantMarkdown): 17 pt text at 1.52, the assistant's bubble as wide as the column, the user's up to 92%. */
const PHONE_TEXT: ChatText = { ...CHAT_TEXT, size: fontSize.xl, lineHeight: 1.52 };
const PHONE_LOOK: ChatSurfaceLook = {
  text: textLook(PHONE_TEXT),
  line: textLook(PHONE_TEXT).lineHeight,
  markdown: { ...PHONE_TEXT, strongWeight: STREAMDOWN_BOLD },
  user: { radius: radius["3xl"], maxW: "92%", py: 6, px: 14 },
  assistant: { radius: radius["3xl"], maxW: "100%", py: 9, px: 14 },
};

export const useChatSurfaceLook = (variant?: ChatVariant): ChatSurfaceLook => {
  const around = useContext(ChatVariantContext);
  return (variant ?? around) === "sidebar" ? SIDEBAR_LOOK : onPhone() ? PHONE_LOOK : FULL_LOOK;
};
