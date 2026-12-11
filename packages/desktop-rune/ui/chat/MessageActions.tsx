import { memo, useCallback, useContext, useEffect, useRef, useState } from "react";
import { toggleManualReadAloud, useManualReadAloudStatus } from "@/features/voice/services/read-aloud/manual-read-aloud";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT } from "@/shared/i18n";
import { DropdownMenu, IconButton, Icons, MenuItem, MenuLabel, type IconData } from "../kit";
import { useTokens } from "../theme";
import { ChatColumnWidthContext } from "./row-visibility";

const COPIED_RESET_MS = 1600;
const COPIED_MENU_CLOSE_MS = 700;
const STACK_ROW_MAX_H = 49;

const ACTION_MOTION = { dur: 0.12, bounce: 0 } as const;
const HOVER_OPACITY: [number, number] = [0, 1];
const ABS_RIGHT_BOTTOM = { right: 0, bottom: 0 } as const;
const ABS_LEFT_BOTTOM = { left: 0, bottom: 0 } as const;

let cachedTimeFormatter: { key: string; formatter: Intl.DateTimeFormat } | null = null;
const formatActionTime = (timestampMs: number): string => {
  const resolved = Intl.DateTimeFormat().resolvedOptions();
  const key = `${resolved.locale}\u0000${resolved.timeZone}`;
  if (!cachedTimeFormatter || cachedTimeFormatter.key !== key) {
    cachedTimeFormatter = {
      key,
      formatter: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }),
    };
  }
  return cachedTimeFormatter.formatter.format(timestampMs);
};

type CopyAttachment = { path?: string; url?: string; mimeType?: string; kind?: string; name?: string };

type MessageActionsProps = {
  text: string;
  messageKey: string;
  showReadAloud?: boolean;
  align?: "start" | "end";
  timestampMs?: number;
  copyAttachment?: CopyAttachment;
  onReply?: (text: string) => void;
};

/** A message action (kit IconButton, ghost sm), shown while the row is hovered unless pinned. */
const RevealAction = memo(function RevealAction({ id, label, title, pinned, onPress, icon, color }: { id?: string; label: string; title?: string; pinned?: boolean; onPress?: () => void; icon: IconData; color?: string }) {
  return (
    <box hoverOpacity={pinned ? undefined : HOVER_OPACITY} opacity={pinned ? 1 : undefined} motion={ACTION_MOTION}>
      <IconButton id={id} icon={icon} label={label} title={title} size="sm" color={color} onPress={onPress} />
    </box>
  );
});

const likelySingleLineActionRail = (text: string, copyAttachment: CopyAttachment | undefined, columnW: number): boolean => {
  if (copyAttachment || text.length === 0 || text.includes("\n")) return false;
  const maxChars = columnW > 0 ? Math.max(24, Math.floor((columnW * 0.85 - 28) / 8.2)) : 42;
  return text.length <= maxChars;
};

/** desktop-ui's `MessageActions`: reply and copy (user), or a ⋮ menu with the time, copy and read aloud (assistant), shown on row hover. */
export const MessageActions = memo(function MessageActions({ text, messageKey, showReadAloud = false, align = "start", timestampMs, copyAttachment, onReply }: MessageActionsProps) {
  const t = useT();
  const tokens = useTokens();
  const columnWidthStore = useContext(ChatColumnWidthContext);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [asRow, setAsRow] = useState(() => likelySingleLineActionRail(text, copyAttachment, columnWidthStore.get()));
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readAloudStatus = useManualReadAloudStatus(messageKey);
  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    },
    [],
  );
  const handleRailSize = useCallback((r: { h: number }) => {
    const next = r.h > 0 && r.h <= STACK_ROW_MAX_H;
    setAsRow((prev) => (prev === next ? prev : next));
  }, []);
  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next && closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);
  const copy = useCallback(async (): Promise<boolean> => {
    const value = text.trim();
    let ok = false;
    if (value) ok = await copyTextToClipboard(value);
    else if (copyAttachment) ok = Boolean((await window.desktop?.media?.copyAttachment?.(copyAttachment))?.ok);
    else return false;
    if (!ok) {
      console.warn("[message-actions] copy failed");
      return false;
    }
    setCopied(true);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return true;
  }, [text, copyAttachment]);
  const handleCopySelect = useCallback(async () => {
    if (!(await copy())) {
      setOpen(false);
      return;
    }
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, COPIED_MENU_CLOSE_MS);
  }, [copy]);
  const handleReplyPress = useCallback(() => {
    onReply?.(text);
  }, [onReply, text]);
  const handleInlineCopyPress = useCallback(() => {
    void copy();
  }, [copy]);

  const isPlaying = readAloudStatus !== "idle";
  const hasText = text.trim().length > 0;
  const hasCopyable = hasText || Boolean(copyAttachment);
  const inlineCopy = !showReadAloud;
  const timestampLabel =
    (inlineCopy ? hasCopyable : open) && typeof timestampMs === "number" && Number.isFinite(timestampMs)
      ? formatActionTime(timestampMs)
      : null;
  const canReply = Boolean(onReply && hasText);
  const copyLabel = copied ? t("app.chat.messageActions.copied") : t("app.chat.messageActions.copy");
  const direction = asRow ? (align === "end" ? "row-reverse" : "row") : "col";
  const absPos = align === "end" ? ABS_RIGHT_BOTTOM : ABS_LEFT_BOTTOM;
  const buttons = (
    <>
      {canReply ? (
        <RevealAction key="reply" label={t("app.chat.messageActions.reply")} onPress={handleReplyPress} icon={Icons.stella.Reply} />
      ) : null}
      {inlineCopy ? (
        hasCopyable ? (
          <RevealAction key="copy" label={copyLabel} title={timestampLabel ? `${copyLabel} · ${timestampLabel}` : copyLabel} pinned={copied} onPress={handleInlineCopyPress} icon={copied ? Icons.stella.Check : Icons.stella.Copy} />
        ) : null
      ) : (
        <DropdownMenu
          key="more"
          id={`message-actions:${messageKey}`}
          open={open}
          onOpenChange={handleOpenChange}
          align={align === "end" ? "end" : "start"}
          sideOffset={6}
          trigger={(trigger) => (
            <RevealAction id={trigger.id} label={t("app.chat.messageActions.more")} pinned={open || isPlaying} onPress={trigger.toggle} icon={Icons.stella.MoreVertical} color={isPlaying ? tokens.c.primary : undefined} />
          )}
        >
          {open ? (
            <>
              {timestampLabel ? <MenuLabel>{timestampLabel}</MenuLabel> : null}
              {hasCopyable ? (
                <MenuItem icon={copied ? Icons.stella.Check : Icons.stella.Copy} keepOpen onSelect={() => void handleCopySelect()}>
                  {copyLabel}
                </MenuItem>
              ) : null}
              {showReadAloud ? (
                <MenuItem icon={readAloudStatus === "loading" ? Icons.stella.LoaderCircle : readAloudStatus === "playing" ? Icons.stella.Square : Icons.stella.Volume2} onSelect={() => void toggleManualReadAloud(messageKey, text)}>
                  {isPlaying ? t("app.chat.messageActions.stopReading") : t("app.chat.messageActions.readAloud")}
                </MenuItem>
              ) : null}
            </>
          ) : null}
        </DropdownMenu>
      )}
    </>
  );
  return (
    <col w={24} selfAlign="stretch" shrink={false} onSize={handleRailSize}>
      {direction === "col" ? (
        <col absolute={absPos} gap={2} align="center" raise={1}>
          {buttons}
        </col>
      ) : (
        <row absolute={absPos} gap={2} align="center" dir={direction === "row-reverse" ? "rtl" : "ltr"} raise={1}>
          {buttons}
        </row>
      )}
    </col>
  );
});
