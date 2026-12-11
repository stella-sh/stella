import { memo, useCallback, useMemo, type ReactNode } from "react";
import { Alert, Platform, StyleSheet, View } from "react-native";
import {
  Markdown,
  List,
  ListItem,
  TaskListItem,
  getTextContent,
  type MarkdownNode,
  type CustomRenderers,
  type CustomRendererProps,
  type NodeStyleOverrides,
  type PartialMarkdownTheme,
} from "react-native-nitro-markdown";
import { parseStellaFileUrl } from "../lib/stella-file-links";
import { openWebLink } from "../lib/open-web-link";
import { parseStellaAppUrl } from "@stella/contracts/workspace-apps";
import { requestOpenApp } from "../lib/workspace-app-links";
import { fadeHex } from "../theme/oklch";
import { fonts } from "../theme/fonts";
import type { Colors } from "../theme/colors";
import { SelectableMarkdownText, nativeMarkdownSelectionAvailable } from "./SelectableMarkdownText";
import { AssistantMarkdownTable } from "./AssistantMarkdownTable";
import { SideScroller } from "./SideScroller";
import { Text } from "./Text";
import { useT } from "../i18n";
import { Image } from "expo-image";
import { EMOTE_SHORTCODE_RE, emoteImageUrl, plainEmoteText, type EmoteLookup } from "@stella/contracts/emotes";
import { useEmoteLookup } from "../lib/emotes";

const BASE_FONT_SIZE = 17;

function buildTheme(colors: Colors): PartialMarkdownTheme {
  return {
    colors: {
      text: colors.text,
      textMuted: colors.textMuted,
      heading: colors.textStrong,
      link: colors.accent,
      code: colors.text,
      codeBackground: fadeHex(colors.muted, 0.35),
      codeLanguage: colors.textMuted,
      blockquote: colors.borderStrong,
      border: fadeHex(colors.border, 0.6),
      surface: "transparent",
      surfaceLight: "transparent",
      accent: colors.accent,
      tableBorder: colors.border,
      tableHeader: fadeHex(colors.muted, 0.4),
      tableHeaderText: colors.textStrong,
      tableRowEven: "transparent",
      tableRowOdd: fadeHex(colors.muted, 0.2),
    },
    fontSizes: {
      xs: 12,
      s: 14,
      m: BASE_FONT_SIZE,
      l: 18,
      xl: 20,
      h1: 22,
      h2: 20,
      h3: 18,
      h4: BASE_FONT_SIZE,
      h5: 15,
      h6: 14,
    },
    fontFamilies: {
      regular: fonts.sans.regular,
      heading: fonts.sans.semiBold,
      mono: fonts.mono.regular,
    },
    headingWeight: "600",
    spacing: {
      xs: 4,
      s: 6,
      m: 10,
      l: 14,
      xl: 20,
    },
    borderRadius: {
      s: 4,
      m: 8,
      l: 12,
    },
    showCodeLanguage: false,
  };
}

function buildNodeStyles(colors: Colors): NodeStyleOverrides {
  const codeBg = fadeHex(colors.muted, 0.35);
  const codeBorder = fadeHex(colors.border, 0.6);
  return {
    paragraph: { marginTop: 0, marginBottom: 10 },
    heading: { marginTop: 12, marginBottom: 6 },
    bold: { fontFamily: fonts.sans.semiBold },
    code_inline: {
      backgroundColor: codeBg,
      borderColor: codeBorder,
      borderWidth: 1,
      borderRadius: 4,
      paddingHorizontal: 5,
      paddingVertical: Platform.OS === "ios" ? 1 : 0,
      fontFamily: fonts.mono.regular,
      fontSize: BASE_FONT_SIZE - 1,
      color: colors.text,
    },
    code_block: {
      backgroundColor: codeBg,
      borderColor: codeBorder,
      borderWidth: 1,
      borderRadius: 8,
      overflow: "hidden",
      paddingVertical: 12,
      marginVertical: 8,
    },
    blockquote: {
      backgroundColor: fadeHex(colors.muted, 0.35),
      borderLeftColor: colors.borderStrong,
      borderLeftWidth: 3,
      paddingVertical: 6,
      paddingHorizontal: 12,
      marginVertical: 8,
      borderRadius: 6,
    },
    horizontal_rule: {
      backgroundColor: colors.border,
      height: 1,
      marginVertical: 12,
    },
    list: { marginVertical: 4 },
    list_item: { marginBottom: 4 },
    table: {
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 6,
      marginVertical: 8,
    },
  };
}

const containsImage = (node: MarkdownNode): boolean => node.type === "image" || Boolean(node.children?.some(containsImage));

const EMOTE_HEIGHT = Math.round(BASE_FONT_SIZE * 1.2);

const hasShownEmote = (text: string, lookup: EmoteLookup): boolean =>
  lookup.shown.size > 0 && text.includes(":") && [...text.matchAll(EMOTE_SHORTCODE_RE)].some((m) => lookup.shown.has(m[1]!));

/** A paragraph with a picture (an image, or an emote drawn inline) renders as React Native text rather than the native selectable run. */
const drawsPicture = (node: MarkdownNode, lookup: EmoteLookup): boolean => containsImage(node) || hasShownEmote(getTextContent(node), lookup);

/** Text with its `:name:` emotes drawn one line tall in place, animated ones playing. */
function EmoteText({ text, lookup }: { text: string; lookup: EmoteLookup }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(EMOTE_SHORTCODE_RE)) {
    const emote = lookup.shown.get(m[1]!);
    if (!emote) continue;
    if (m.index! > at) parts.push(text.slice(at, m.index));
    parts.push(
      <Image
        key={m.index}
        source={{ uri: emoteImageUrl(emote) }}
        style={{ height: EMOTE_HEIGHT, width: Math.round((EMOTE_HEIGHT * emote.w) / emote.h) }}
        contentFit="contain"
        cachePolicy="disk"
        autoplay
        accessibilityLabel={emote.name}
      />,
    );
    at = m.index! + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <Text>{parts}</Text>;
}

const PARSER_OPTIONS = { gfm: true, math: false, html: false } as const;
const codeStyles = StyleSheet.create({
  content: { paddingHorizontal: 12 },
  selectable: { minWidth: 100 },
  selectableText: { fontFamily: fonts.mono.regular, fontSize: 16 },
  text: {
    fontFamily: fonts.mono.regular,
    fontSize: 14,
    lineHeight: 21,
    ...(Platform.OS === "android" && { includeFontPadding: false }),
  },
});

const containerStyle = StyleSheet.create({
  wrapper: { width: "100%" },
  hug: {},
});

const EMBEDDED_IMAGE_OPTIONS = {
  allowedProtocols: ["http:", "https:", "data:"],
} as const;

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  colors,
  selectable = false,
  fill = true,
  embeddedImages = false,
  onStellaFileLink,
  onAskStella,
  listItemFooter,
}: {
  text: string;
  colors: Colors;
  selectable?: boolean;
  fill?: boolean;
  embeddedImages?: boolean;
  onStellaFileLink?: (path: string) => void;
  onAskStella?: (text: string) => void;
  listItemFooter?: (index: number) => ReactNode;
}) {
  const theme = useMemo(() => buildTheme(colors), [colors]);
  const nodeStyles = useMemo(() => buildNodeStyles(colors), [colors]);
  const t = useT();
  const emoteLookup = useEmoteLookup();
  const source = useMemo(() => plainEmoteText(text, emoteLookup), [text, emoteLookup]);

  const onLinkPress = useCallback(
    (url: string): boolean => {
      const appSlug = parseStellaAppUrl(url);
      if (appSlug) {
        requestOpenApp(appSlug);
        return false;
      }
      const stellaFilePath = parseStellaFileUrl(url);
      if (stellaFilePath) {
        if (onStellaFileLink) {
          onStellaFileLink(stellaFilePath);
        } else {
          Alert.alert(
            "File preview unavailable",
            "This file can't be previewed from this chat.",
          );
        }
        return false;
      }
      void openWebLink(url).then((opened) => {
        if (!opened) Alert.alert(t("shell.display.canvasShare.toasts.openFailed"), url);
      });
      return false;
    },
    [onStellaFileLink, t],
  );

  const renderers = useMemo<CustomRenderers>(
    () => ({
      ...(selectable && nativeMarkdownSelectionAvailable ? {
        list: ({ node, Renderer }: CustomRendererProps) => (
          <List ordered={node.ordered ?? false} start={node.start} depth={0}>
            {(node.children ?? []).map((item, index) => {
              const groups: MarkdownNode[] = [];
              let inline: MarkdownNode[] = [];
              const flush = () => {
                if (inline.length) groups.push({ type: "paragraph", children: inline });
                inline = [];
              };
              for (const child of item.children ?? []) {
                if (["paragraph", "list", "blockquote", "code_block", "table", "image", "heading", "horizontal_rule"].includes(child.type)) {
                  flush(); groups.push(child);
                } else inline.push(child);
              }
              flush();
              const body = groups.map((group, groupIndex) => group.type === "paragraph" && !drawsPicture(group, emoteLookup)
                ? <SelectableMarkdownText onAskStella={onAskStella} key={groupIndex} node={group} colors={colors} onLinkPress={onLinkPress} />
                : <Renderer key={groupIndex} node={group} depth={1} inListItem />);
              return item.type === "task_list_item"
                ? <TaskListItem key={index} checked={item.checked ?? false}>{body}</TaskListItem>
                : <ListItem key={index} index={index} ordered={node.ordered ?? false} start={node.start ?? 1}>{body}</ListItem>;
            })}
          </List>
        ),
        paragraph: ({ node }: CustomRendererProps) => drawsPicture(node, emoteLookup) ? undefined : (
          <View style={{ marginBottom: 10 }}>
            <SelectableMarkdownText onAskStella={onAskStella} node={node} colors={colors} onLinkPress={onLinkPress} />
          </View>
        ),
        heading: ({ node, level }: CustomRendererProps) => drawsPicture(node, emoteLookup) ? undefined : (
          <View style={{ marginTop: 12, marginBottom: 6 }}>
            <SelectableMarkdownText onAskStella={onAskStella} node={node} colors={colors} onLinkPress={onLinkPress}
              textStyle={{ fontFamily: fonts.sans.semiBold, color: colors.textStrong, fontSize: [22, 20, 18, 17, 15, 14][(level ?? 1) - 1] }} />
          </View>
        ),
      } : listItemFooter ? {
        list: ({ node, Renderer }: CustomRendererProps) => (
          <List ordered={node.ordered ?? false} start={node.start} depth={0} style={nodeStyles.list}>
            {(node.children ?? []).map((item, index) => (
              <ListItem key={index} index={index} ordered={node.ordered ?? false} start={node.start ?? 1}>
                <Renderer node={item} depth={1} inListItem parentIsText={false} />
                {listItemFooter(index)}
              </ListItem>
            ))}
          </List>
        ),
      } : {}),
      ...(emoteLookup.shown.size > 0 ? {
        text: ({ node }: CustomRendererProps) => hasShownEmote(node.content ?? "", emoteLookup)
          ? <EmoteText text={node.content ?? ""} lookup={emoteLookup} />
          : undefined,
      } : {}),
      code_block: ({ node }: CustomRendererProps) => (
        <View style={nodeStyles.code_block}>
          <SideScroller contentContainerStyle={codeStyles.content}>
            {selectable && nativeMarkdownSelectionAvailable ? (
              <View style={codeStyles.selectable}>
                <SelectableMarkdownText onAskStella={onAskStella} node={node} colors={colors} textStyle={codeStyles.selectableText} />
              </View>
            ) : (
              <Text style={[codeStyles.text, { color: colors.text }]} selectable={selectable}>
                {getTextContent(node)}
              </Text>
            )}
          </SideScroller>
        </View>
      ),
      table: ({ node, Renderer }: CustomRendererProps) => (
        <AssistantMarkdownTable
          node={node}
          Renderer={Renderer}
          colors={colors}
          selectable={selectable}
          onAskStella={onAskStella}
          onLinkPress={onLinkPress}
        />
      ),
    }),
    [colors, selectable, nodeStyles, onLinkPress, onAskStella, listItemFooter, emoteLookup],
  );

  const content: ReactNode = (
    <Markdown
      options={PARSER_OPTIONS}
      theme={theme}
      styles={nodeStyles}
      stylingStrategy="minimal"
      renderers={renderers}
      onLinkPress={onLinkPress}
      selectable={selectable}
      {...(embeddedImages ? { imageOptions: EMBEDDED_IMAGE_OPTIONS } : {})}
    >
      {source}
    </Markdown>
  );

  return (
    <View style={fill ? containerStyle.wrapper : containerStyle.hug}>
      {content}
    </View>
  );
});
