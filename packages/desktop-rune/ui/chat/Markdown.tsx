import { fileURLToPath } from "node:url";
import { memo, useCallback, useMemo, useState } from "react";
import { driveLinkTarget, isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import { openCloudAppPanel } from "@/features/cloud/open-cloud-app-panel";
import { maybeHandleCanvasShareUrl } from "@/features/canvas-share/open-shared-canvas";
import { normalizedHttpUrl, openUrlInStellaBrowser } from "@/features/chat/lib/stella-web-links";
import { openLocalPath, showOpenPathError } from "@/features/chat/lib/open-local-path";
import { useOpenConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { driveLinkEntry } from "@/features/workspace-display/derive-conversation-files";
import { shouldUseBoundedMarkdownPlaintext } from "@/features/chat/streaming/markdown-chunks";
import { translateNow } from "@/shared/i18n";
import { derive, useTokens, type Tokens } from "../theme";
import type { MarkdownBlockKind } from "@/shell/display/markdown-document";
import { markdownStyle, tableWidthStyle, useCodeActions, useTableActions, type ChatText } from "../kit";
import { fetchedImageSources, prepareChatMarkdown, stellaAppSlug, stellaFilePath } from "./markdown-source";
import { BUBBLE_FEATURES, CHAT_TABLE_HEADER_WEIGHT, useChatSurfaceLook } from "./chat-text";
import { rune } from "./engine";
import { addContextMenu } from "./context-menu";
import { copyImage, copyText, fileMenu, linkMenu, otherLinkMenu, webImageMenu } from "@/platform/context-menu";
import type { MenuSection } from "@/platform/context-menu";
import { plainEmoteText } from "@stella/contracts/emotes";
import { useEmoteLookup, useEmoteSources } from "@/features/emotes/emotes-store";

interface MarkdownProps {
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
  /** An in-page link (`#id`), as written. Without it such a link does nothing. */
  onAnchor?: (fragment: string) => void;
}

/** Opens a chat web link as a reply's links open: in Stella's browser, or the system browser without one. */
export const openChatWebLink = (url: string) => {
  if (maybeHandleCanvasShareUrl(url)) return;
  const api = window.desktop?.browserView;
  if (!api) {
    void window.desktop?.system?.openExternal(url);
    return;
  }
  void openUrlInStellaBrowser(url, api).catch(() => window.desktop?.system?.openExternal(url));
};

const openLocal = (filePath: string) => {
  if (isCloudWorkspacePath(filePath)) {
    showOpenPathError(translateNow("app.chat.fileLink.cloudWorkspaceOnly"));
    return;
  }
  void openLocalPath(filePath).then((error) => {
    if (error) showOpenPathError(error);
  });
};

const chatMarkdownStyle = (t: Tokens, chat: ChatText) =>
  derive(t, `chat-markdown:${chat.size}:${chat.color ?? ""}`, (t) => ({
    ...markdownStyle(t, chat, false),
    body: { ...markdownStyle(t, chat, false).body, features: BUBBLE_FEATURES },
    codeMargin: [16, 16] as [number, number],
    tableMargin: [16, 16] as [number, number],
    tableHeaderWeight: CHAT_TABLE_HEADER_WEIGHT,
    tableFrame: { ...markdownStyle(t, chat, false).tableFrame, actionsFill: t.c.chatAssistantBubbleFillTop },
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

/** The space one Markdown draws between a block ending `above` and one starting `below` (CSS-collapsed margins), for Markdown split over several elements. */
export const markdownBlockGap = (t: Tokens, chat: ChatText, above: MarkdownBlockKind, below: MarkdownBlockKind): number => {
  const style = chatMarkdownStyle(t, chat);
  return Math.max(blockMargins(style, above)[1] ?? 0, blockMargins(style, below)[0] ?? 0);
};

/** desktop-ui's chat `Markdown` (Streamdown, static) on the engine's Markdown, with Stella's file and app links. */
export const Markdown = memo(function Markdown({ text, cacheKey, hideHorizontalRules = false, hiddenFilePaths, chat: chatOverride, onContextMenu, joinSelection = false, plainTextFrom, textWidth, driveOwner, onAnchor }: MarkdownProps) {
  const t = useTokens();
  const surface = useChatSurfaceLook();
  const chat = chatOverride ?? surface.markdown;
  const [anonKey] = useState(() => `md-${Math.random().toString(36).slice(2)}`);
  const openFile = useOpenConversationFile();
  const tables = useTableActions(`md:${cacheKey ?? anonKey}`);
  const style = chatMarkdownStyle(t, chat);
  const code = useCodeActions();
  const mdStyle = useMemo(() => {
    const framed = code.withCopied(tables.withFrame(style));
    const sized = textWidth ? { ...framed, ...tableWidthStyle(t, textWidth) } : framed;
    return joinSelection ? { ...sized, joinSelection } : sized;
  }, [t, style, tables.withFrame, code.withCopied, joinSelection, textWidth]);
  const linkStyles = derive(t, "chat-markdown-links", (t) => [{ prefix: "stella-file:", color: t.c.textInteractive, underline: t.c.textInteractive }]);
  const hiddenKey = hiddenFilePaths?.join("\0") ?? "";
  const emoteLookup = useEmoteLookup();
  const emotes = useEmoteSources();
  const source = useMemo(
    () => plainEmoteText(prepareChatMarkdown(text, { hideHorizontalRules, hiddenFilePaths: hiddenKey ? hiddenKey.split("\0") : [] }), emoteLookup),
    [hiddenKey, hideHorizontalRules, text, emoteLookup],
  );
  const images = useMemo(() => fetchedImageSources(source), [source]);
  const onLink = useCallback(
    (href: string) => {
      if (href.startsWith("#")) return onAnchor?.(href);
      const slug = stellaAppSlug(href);
      if (slug) return openCloudAppPanel({ appId: slug });
      const filePath = stellaFilePath(href);
      if (filePath !== null) {
        const driveEntry = driveLinkEntry(filePath, Date.now(), driveOwner);
        if (driveEntry) {
          void openFile(driveEntry);
          return;
        }
        return openLocal(filePath);
      }
      const url = normalizedHttpUrl(href);
      if (url) return openChatWebLink(url);
      void rune().shell.openExternal(href);
    },
    [driveOwner, openFile, onAnchor],
  );
  // A right-click on a link opens the link's own menu, never the message's (the engine gives the press to the link).
  const onLinkContextMenu = useCallback(
    ({ href, x, y }: { href: string; x: number; y: number }) => {
      addContextMenu({ x, y }, async (): Promise<MenuSection[]> => {
        const slug = stellaAppSlug(href);
        if (slug) return [[{ label: translateNow("contextMenu.open"), run: () => openCloudAppPanel({ appId: slug }) }]];
        const filePath = stellaFilePath(href);
        if (filePath !== null) {
          const driveEntry = driveLinkEntry(filePath, Date.now(), driveOwner);
          const cloudPath = driveEntry?.cloudDriveFile?.path;
          if (driveEntry && cloudPath) return await fileMenu(driveLinkTarget(cloudPath), { open: () => void openFile(driveEntry) })();
          return await fileMenu(filePath, { open: () => openLocal(filePath) })();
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
        const local = images[src] ?? src;
        if (/^(?:blob|data):/i.test(local)) return null;
        const path = local.startsWith("file:") ? fileURLToPath(local) : local;
        return await fileMenu(path, { open: () => openLocal(path), image: true })();
      }, { claims: ["image"] });
    },
    [images],
  );
  if (plainTextFrom === undefined ? shouldUseBoundedMarkdownPlaintext(text.length) : text.length >= plainTextFrom) {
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
