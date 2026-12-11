import { createContext, useContext } from "react";
import { CHAT_TEXT, CHAT_TEXT_COMPACT, type ChatText } from "../kit";
import { radius } from "@/theme";

/** `.chat-viewport-region`'s `--chat-text-*` metrics as an engine text look. */
export const CHAT_TEXT_LOOK = {
  size: CHAT_TEXT.size,
  weight: CHAT_TEXT.weight,
  lineHeight: Math.round(CHAT_TEXT.size * CHAT_TEXT.lineHeight * 100) / 100,
  tracking: 0,
};

/** One chat line: `--chat-text-size × --chat-text-line-height`. */
export const CHAT_LINE = CHAT_TEXT_LOOK.lineHeight;

/** `.chat-bubble-text`: `font-kerning: none` and `font-variant-ligatures: none`, which also turns off contextual alternates. */
export const BUBBLE_FEATURES = "'kern' 0, 'liga' 0, 'clig' 0, 'dlig' 0, 'hlig' 0, 'calt' 0";

/** `--chat-text-color`: textStrong in the timeline, the bubble's text colour inside a bubble. */
export const ChatTextColor = createContext<string | null>(null);
export const useChatTextColor = (fallback: string) => useContext(ChatTextColor) ?? fallback;

/** `.chat-conversation-surface--sidebar` (compact-conversation.css) vs the full chat timeline. */
export type ChatVariant = "full" | "sidebar";
export const ChatVariantContext = createContext<ChatVariant>("full");

export type ChatSurfaceLook = {
  text: typeof CHAT_TEXT_LOOK;
  line: number;
  markdown: ChatText;
  user: { radius: number; maxW: `${number}%`; py: number; px: number };
  assistant: { radius: number; maxW: `${number}%`; py: number; px: number };
};

/** Streamdown draws bold and table headers as `font-semibold`, over `.markdown strong`'s medium. */
const STREAMDOWN_BOLD = 600;

/** Assistant table headers take `--chat-text-strong-weight` (medium), over Streamdown's semibold. */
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

export const useChatSurfaceLook = (): ChatSurfaceLook => (useContext(ChatVariantContext) === "sidebar" ? SIDEBAR_LOOK : FULL_LOOK);
