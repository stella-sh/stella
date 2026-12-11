import { memo, useMemo, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import { getComposerAppSelections } from "@/features/chat/composer-context";
import { ActivityContextChip, AppSelectionChips, CompactContextPills, FileContextChip, PastedTextChip, PendingCaptureTile, ScreenshotContextChip, SelectedTextChip, ShowCaptureChip, WindowContextChip } from "./ComposerContextChips";
import { AttachmentTileRow, type AttachmentTileItem } from "./AttachmentTiles";

type ComposerContextVariant = "full" | "compact";
type SetChatContext = Dispatch<SetStateAction<ChatContext | null>>;
type SharedContextProps = { variant: ComposerContextVariant; chatContext: ChatContext | null; setChatContext: SetChatContext };

const windowLabel = (chatWindow: NonNullable<ChatContext["window"]>) => (chatWindow.title ? `${chatWindow.app} — ${chatWindow.title}` : chatWindow.app);

const Pills = ({ variant, children }: { variant: ComposerContextVariant; children: ReactNode }) => <CompactContextPills.Provider value={variant === "compact"}>{children}</CompactContextPills.Provider>;

export const ComposerWindowContextSection = memo(function ComposerWindowContextSection({ chatContext, setChatContext }: SharedContextProps) {
  if (!chatContext?.window) return null;
  return <WindowContextChip chatWindow={chatContext.window} chatWindowScreenshot={chatContext.windowScreenshot} capturePending={chatContext.capturePending} setChatContext={setChatContext} textFormatter={windowLabel} />;
});

export const ComposerAttachmentTilesSection = memo(function ComposerAttachmentTilesSection({ chatContext, setChatContext }: SharedContextProps) {
  const showCaptures = chatContext?.showCaptures;
  const regionScreenshots = chatContext?.regionScreenshots;
  const capturePendingWithoutWindow = Boolean(chatContext?.capturePending && !chatContext.window);
  const files = chatContext?.files;
  const pastedTexts = chatContext?.pastedTexts;
  const items = useMemo<AttachmentTileItem[]>(() => {
    const next: AttachmentTileItem[] = [];
    if (showCaptures) {
      for (const capture of showCaptures) {
        next.push({ key: `show-capture-${capture.id}`, node: <ShowCaptureChip capture={capture} setChatContext={setChatContext} /> });
      }
    }
    if (regionScreenshots) {
      for (let index = 0; index < regionScreenshots.length; index += 1) {
        next.push({ key: `screenshot-${index}`, node: <ScreenshotContextChip screenshot={regionScreenshots[index]!} index={index} setChatContext={setChatContext} /> });
      }
    }
    if (capturePendingWithoutWindow) next.push({ key: "capture-pending", node: <PendingCaptureTile /> });
    if (files) {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]!;
        next.push({ key: `file-${index}-${file.name}`, node: <FileContextChip file={file} index={index} setChatContext={setChatContext} /> });
      }
    }
    if (pastedTexts) {
      for (let index = 0; index < pastedTexts.length; index += 1) {
        next.push({ key: `pasted-${index}`, node: <PastedTextChip text={pastedTexts[index]!} index={index} setChatContext={setChatContext} /> });
      }
    }
    return next;
  }, [capturePendingWithoutWindow, files, pastedTexts, regionScreenshots, setChatContext, showCaptures]);
  if (items.length === 0) return null;
  return <AttachmentTileRow items={items} align="start" />;
});

export const ComposerAppSelectionContextSection = memo(function ComposerAppSelectionContextSection({ variant, chatContext, setChatContext }: SharedContextProps) {
  const appSelections = getComposerAppSelections(chatContext);
  if (appSelections.length === 0) return null;
  return (
    <Pills variant={variant}>
      <AppSelectionChips appSelections={appSelections} setChatContext={setChatContext} />
    </Pills>
  );
});

export const ComposerActivityContextSection = memo(function ComposerActivityContextSection({ variant, chatContext, setChatContext }: SharedContextProps) {
  if (!chatContext?.activity) return null;
  return (
    <Pills variant={variant}>
      <ActivityContextChip activity={chatContext.activity} setChatContext={setChatContext} />
    </Pills>
  );
});

export const ComposerSelectedTextContextSection = memo(function ComposerSelectedTextContextSection({
  variant,
  selectedText,
  setSelectedText,
  setChatContext,
}: {
  variant: ComposerContextVariant;
  selectedText: string | null;
  setSelectedText: Dispatch<SetStateAction<string | null>>;
  setChatContext: SetChatContext;
}) {
  if (!selectedText) return null;
  return (
    <Pills variant={variant}>
      <SelectedTextChip selectedText={selectedText} setSelectedText={setSelectedText} setChatContext={setChatContext} />
    </Pills>
  );
});
