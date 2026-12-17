import { fileURLToPath } from "node:url";
import { memo, useCallback, useMemo, useState } from "react";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { maybeHandleCanvasShareUrl } from "@/features/canvas-share/open-shared-canvas";
import { normalizedHttpUrl, openUrlInStellaBrowser } from "@/features/chat/lib/stella-web-links";
import { openReplyFile } from "@/features/chat/lib/open-reply-file";
import { useOpenConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { driveLinkEntry } from "@/features/workspace-display/derive-conversation-files";
import { shouldUseBoundedMarkdownPlaintext } from "@/features/chat/streaming/markdown-chunks";
import { translateNow } from "@/shared/i18n";
import { derive, mix, useTokens, type Tokens } from "../theme";
import type { MarkdownBlockKind } from "@/shell/display/markdown-document";
import { markdownStyle, tableWidthStyle, useCodeActions, useTableActions, type ChatText } from "../kit";
import { phoneTableSource } from "./phone-tables";
import { fetchedImageSources, prepareChatMarkdown, stellaFilePath } from "./markdown-source";
import { BUBBLE_FEATURES, CHAT_TABLE_HEADER_WEIGHT, useChatSurfaceLook } from "./chat-text";
import { rune } from "./engine";
import { onPhone } from "../shell/phone";
import { addContextMenu } from "./context-menu";
import { copyImage, copyText, fileMenu, linkMenu, otherLinkMenu, webImageMenu } from "@/platform/context-menu";
import type { MenuSection } from "@/platform/context-menu";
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
  joinSelection?: boolean;
  plainTextFrom?: number;
  textWidth?: number;
  driveOwner?: string | null;
  onAnchor?: (fragment: string) => void;
}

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

const chatMarkdownStyle = (t: Tokens, chat: ChatText) =>
  derive(t, `chat-markdown:${chat.size}:${chat.color ?? ""}:${onPhone()}`, (t) => ({
    ...markdownStyle(t, chat, false),
    body: { ...markdownStyle(t, chat, false).body, features: BUBBLE_FEATURES },
    codeMargin: [16, 16] as [number, number],
    tableMargin: [16, 16] as [number, number],
    tableHeaderWeight: CHAT_TABLE_HEADER_WEIGHT,
    tableFrame: { ...markdownStyle(t, chat, false).tableFrame, actionsFill: t.c.chatAssistantBubbleFillTop },
    ...(onPhone() ? phoneTableLook(t, chat) : null),
  }));

const blockMargins = (style: ReturnType<typeof chatMarkdownStyle>, kind: MarkdownBlockKind): readonly number[] => {
  switch (kind) {
    case "para":
      return style.paragraphMargin;
    case "heading1":
    case "heading2":
    case "heading3":
    case "heading4":
      return style.headingMargins[Number(kind.slice(-1)) - 1]!;
    case "list":
      return style.listMargin;
    case "code":
      return style.codeMargin;
    case "quote":
      return style.quoteMargin;
    case "rule":
      return style.ruleMargin;
    case "table":
      return style.tableMargin;
    case "none":
      return [0, 0];
  }
};

export const markdownBlockGap = (t: Tokens, chat: ChatText, above: MarkdownBlockKind, below: MarkdownBlockKind): number => {
  const style = chatMarkdownStyle(t, chat);
  return Math.max(blockMargins(style, above)[1] ?? 0, blockMargins(style, below)[0] ?? 0);
};

export const Markdown = memo(function Markdown({ text, documentAssets, cacheKey, hideHorizontalRules = false, hiddenFilePaths, chat: chatOverride, onContextMenu, joinSelection = false, plainTextFrom, textWidth, driveOwner, onAnchor }: MarkdownProps) {
  const t = useTokens();
  const surface = useChatSurfaceLook();
  const chat = chatOverride ?? surface.markdown;
  const [anonKey] = useState(() => `md-${Math.random().toString(36).slice(2)}`);
  const openFile = useOpenConversationFile();
  const tables = useTableActions(`md:${cacheKey ?? anonKey}`);
  const phone = onPhone();
  const style = chatMarkdownStyle(t, chat);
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
      if (href.startsWith("#")) return onAnchor?.(href);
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
    [driveOwner, openFile, onAnchor, documentAssets],
  );
  const onLinkContextMenu = useCallback(
    ({ href, x, y }: { href: string; x: number; y: number }) => {
      addContextMenu({ x, y }, async (): Promise<MenuSection[]> => {
        const filePath = stellaFilePath(href);
        if (filePath !== null) {
          const driveEntry = driveLinkEntry(filePath, Date.now(), driveOwner);
          const cloudPath = driveEntry?.cloudDriveFile?.path;
          if (driveEntry && cloudPath) return await fileMenu(driveLinkTarget(cloudPath), { open: () => void openFile(driveEntry) })();
          return await fileMenu(filePath, { open: () => void openReplyFile(filePath, driveOwner) })();
        }
        const url = normalizedHttpUrl(href);
        return [url ? linkMenu(url) : otherLinkMenu(href)];
      }, { claims: ["link"] });
    },
    [driveOwner, openFile],
  );
  const onCodeContextMenu = useCallback(({ source, x, y }: { source: string; x: number; y: number }) => {
    addContextMenu({ x, y }, () => [[{ label: translateNow("contextMenu.copyCode"), run: () => copyText(source) }]], { claims: ["code"] });
  }, []);
  const onImageContextMenu = useCallback(
    ({ src, x, y }: { src: string; x: number; y: number }) => {
      addContextMenu({ x, y }, async (): Promise<MenuSection[] | null> => {
        const url = normalizedHttpUrl(src);
        if (url) return webImageMenu(url);
        if (/^data:image\//i.test(src)) return [[{ label: translateNow("contextMenu.copyImage"), run: () => copyImage({ src }) }]];
        if (documentAssets && src.startsWith("blob:document-")) return null;
        const local = images[src] ?? src;
        if (/^(?:blob|data):/i.test(local)) return null;
        const path = local.startsWith("file:") ? fileURLToPath(local) : local;
        return await fileMenu(path, { open: () => void openReplyFile(path, driveOwner), image: true })();
      }, { claims: ["image"] });
    },
    [images, driveOwner, documentAssets],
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
      <markdown id={`md:${cacheKey ?? anonKey}`} src={source} selectable wrapAnywhere mdStyle={mdStyle} linkStyles={linkStyles} images={images} emotes={emotes} imageRadius={6} onLink={onLink} onLinkContextMenu={onLinkContextMenu} onCodeAction={code.onCodeAction} onCodeContextMenu={onCodeContextMenu} onImageContextMenu={onImageContextMenu} onTableAction={tables.onTableAction} onContextMenu={onContextMenu} w="fit" maxW="full" />
      {tables.overlay}
    </>
  );
});
