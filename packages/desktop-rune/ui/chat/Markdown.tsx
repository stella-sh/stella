import { memo, useCallback, useMemo, useState } from "react";
import { openCloudAppPanel } from "@/features/cloud/open-cloud-app-panel";
import { maybeHandleCanvasShareUrl } from "@/features/canvas-share/open-shared-canvas";
import { normalizedHttpUrl, openUrlInStellaBrowser } from "@/features/chat/lib/stella-web-links";
import { openReplyFile } from "@/features/chat/lib/open-reply-file";
import { useOpenConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { driveLinkEntry } from "@/features/workspace-display/derive-conversation-files";
import { shouldUseBoundedMarkdownPlaintext } from "@/features/chat/streaming/markdown-chunks";
import { derive, mix, useTokens, type Tokens } from "../theme";
import { markdownStyle, tableWidthStyle, useCodeActions, useTableActions, type ChatText } from "../kit";
import { phoneTableSource } from "./phone-tables";
import { fetchedImageSources, prepareChatMarkdown, stellaAppSlug, stellaFilePath } from "./markdown-source";
import { BUBBLE_FEATURES, CHAT_TABLE_HEADER_WEIGHT, useChatSurfaceLook } from "./chat-text";
import { rune } from "./engine";
import { onPhone } from "../shell/phone";
import { plainEmoteText } from "@stella/contracts/emotes";
import { useEmoteLookup, useEmoteSources } from "@/features/emotes/emotes-store";

import type { MarkdownAssets } from "@/shell/display/use-markdown-assets";

interface MarkdownProps {
  documentAssets?: MarkdownAssets;
  text: string;
  cacheKey?: string;
  hideHorizontalRules?: boolean;
  hiddenFilePaths?: readonly string[];
  chat?: ChatText;
  onContextMenu?: (at: { x: number; y: number }) => void;
  /** Inside the timeline's selection group: a selection runs on across messages, as the page's does. */
  joinSelection?: boolean;
  /** Text this long or longer is drawn as plain text, unparsed (a chat reply's bound by default). */
  plainTextFrom?: number;
  /** The most width the Markdown may take, when its tables need it: they wrap their prose to it, and scroll sideways only when their longest words don't fit (`tableWidthStyle`). */
  textWidth?: number;
  /** In a paired computer's chat (that chat): its Drive links open from that computer's own Drive. */
  driveOwner?: string | null;
}

/** Opens a chat web link as a reply's links open: a Safari sheet on a phone, else in Stella's browser, or the system browser without one. */
export const openChatWebLink = (url: string) => {
  if (maybeHandleCanvasShareUrl(url)) return;
  // A phone opens a reply's web link in a Safari sheet, as packages/mobile's `openWebLink` does.
  if (onPhone()) return void rune().shell.openExternal(url, { inApp: true });
  const api = window.desktop?.browserView;
  if (!api) {
    void window.desktop?.system?.openExternal(url);
    return;
  }
  void openUrlInStellaBrowser(url, api).catch(() => window.desktop?.system?.openExternal(url));
};

/** Phone table cells: a step under the 17 pt reply text, figures at one width. */
const PHONE_TABLE_SIZE = 15;
/** Phone table columns: the space after each cell's text (cells start flush, as on desktop). */
const PHONE_TABLE_GAP = 20;

/**
 * A phone reply's tables: 15 pt cells with tabular figures, hairline row rules, and a firmer rule
 * under the header. Which cells may wrap is decided in the source (`phoneTableSource`).
 */
function phoneTableLook(t: Tokens, chat: ChatText) {
  const text = chat.color ?? t.c.chatAssistantBubbleText;
  const font = { size: PHONE_TABLE_SIZE, weight: chat.weight, lineHeight: 21, tracking: 0 };
  return {
    tableFont: font,
    tableTabular: true,
    tableCellPadding: [PHONE_TABLE_GAP, 9],
    tableHeaderPadEdges: [PHONE_TABLE_GAP, 6, 8],
    tableRules: mix(text, 14, "transparent"),
    tableRuleWidth: 0.5,
    tableHeaderRule: mix(text, 30, "transparent"),
    tableHeaderRuleWidth: 1,
    tableMargin: [14, 14],
  };
}

/**
 * `tableWidthStyle` on a phone: a table fills the bubble, and one too wide for it scrolls sideways
 * with its columns whole, its hidden side fading out instead of a scroll bar (phones show none).
 */
const phoneTableWidth = (width: number) => ({ textWidth: Math.max(1, Math.floor(width)), tableFullWidth: true, tableShrink: "widestFirst", tableFade: 28 });

/** desktop-ui's chat `Markdown` (Streamdown, static) on the engine's Markdown, with Stella's file and app links. */
export const Markdown = memo(function Markdown({ text, documentAssets, cacheKey, hideHorizontalRules = false, hiddenFilePaths, chat: chatOverride, onContextMenu, joinSelection = false, plainTextFrom, textWidth, driveOwner }: MarkdownProps) {
  const t = useTokens();
  const surface = useChatSurfaceLook();
  const chat = chatOverride ?? surface.markdown;
  const [anonKey] = useState(() => `md-${Math.random().toString(36).slice(2)}`);
  const openFile = useOpenConversationFile();
  const tables = useTableActions(`md:${cacheKey ?? anonKey}`);
  const phone = onPhone();
  const style = derive(t, `chat-markdown:${chat.size}:${chat.color ?? ""}:${phone}`, (t) => ({
    ...markdownStyle(t, chat, false),
    body: { ...markdownStyle(t, chat, false).body, features: BUBBLE_FEATURES },
    codeMargin: [16, 16],
    tableMargin: [16, 16],
    tableHeaderWeight: CHAT_TABLE_HEADER_WEIGHT,
    tableFrame: { ...markdownStyle(t, chat, false).tableFrame, actionsFill: t.c.chatAssistantBubbleFillTop },
    ...(phone ? phoneTableLook(t, chat) : null),
  }));
  const code = useCodeActions();
  const mdStyle = useMemo(() => {
    const framed = code.withCopied(tables.withFrame(style));
    // Only a reply with a table (or a document) passes a width; its tables fill it.
    const sized = textWidth ? { ...framed, ...(phone ? phoneTableWidth(textWidth) : { ...tableWidthStyle(t, textWidth), tableFullWidth: true }) } : framed;
    return joinSelection ? { ...sized, joinSelection } : sized;
  }, [t, style, tables.withFrame, code.withCopied, joinSelection, textWidth, phone]);
  const linkStyles = derive(t, "chat-markdown-links", (t) => [{ prefix: "stella-file:", color: t.c.textInteractive, underline: t.c.textInteractive }]);
  const hiddenKey = hiddenFilePaths?.join("\0") ?? "";
  const emoteLookup = useEmoteLookup();
  const emotes = useEmoteSources();
  const plain = plainTextFrom === undefined ? shouldUseBoundedMarkdownPlaintext(text.length) : text.length >= plainTextFrom;
  const source = useMemo(() => {
    if (plain) return "";
    const prepared = plainEmoteText(prepareChatMarkdown(text, { hideHorizontalRules, hiddenFilePaths: hiddenKey ? hiddenKey.split("\0") : [] }), emoteLookup);
    return phone && textWidth ? phoneTableSource(prepared, textWidth, PHONE_TABLE_SIZE, PHONE_TABLE_GAP) : prepared;
  }, [plain, hiddenKey, hideHorizontalRules, text, emoteLookup, phone, textWidth]);
  const images = useMemo(() => documentAssets ? { ...fetchedImageSources(source), ...documentAssets.images } : fetchedImageSources(source), [source, documentAssets]);
  const onLink = useCallback(
    (href: string) => {
      if (documentAssets && href.startsWith("blob:document-")) {
        const target = documentAssets.links.get(href);
        if (target) void openReplyFile(target);
        return;
      }
      const slug = stellaAppSlug(href);
      if (slug) return openCloudAppPanel({ appId: slug });
      const filePath = stellaFilePath(href);
      if (filePath !== null) {
        const driveEntry = driveLinkEntry(filePath, Date.now(), driveOwner);
        if (driveEntry) {
          void openFile(driveEntry);
          return;
        }
        return void openReplyFile(filePath, driveOwner);
      }
      const url = normalizedHttpUrl(href);
      if (url) return openChatWebLink(url);
      void rune().shell.openExternal(href);
    },
    [driveOwner, openFile, documentAssets],
  );
  if (plain) {
    return (
      <text {...surface.text} color={t.c.chatAssistantBubbleText} features={BUBBLE_FEATURES} wrapAnywhere selectable onContextMenu={onContextMenu}>
        {plainEmoteText(text, emoteLookup)}
      </text>
    );
  }
  return (
    <>
      <markdown id={`md:${cacheKey ?? anonKey}`} src={source} selectable wrapAnywhere mdStyle={mdStyle} linkStyles={linkStyles} images={images} emotes={emotes} imageRadius={6} onLink={onLink} onCodeAction={code.onCodeAction} onTableAction={tables.onTableAction} onContextMenu={onContextMenu} w="fit" maxW="full" />
      {tables.overlay}
    </>
  );
});
