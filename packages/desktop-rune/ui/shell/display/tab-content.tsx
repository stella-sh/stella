import { memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { OfficePreviewRef } from "@stella/contracts/office-preview";
import type { DisplayPayload } from "@stella/contracts/desktop/display-payload";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import { useDisplayFileBytes } from "@/shared/hooks/use-display-file-data";
import { useT, useTPlural } from "@/shared/i18n";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { useFilePreviewActions } from "@/features/chat/hooks/use-file-preview-actions";
import { DELIMITED_PREVIEW_MAX_BYTES } from "@/shell/display/parse-delimited-rows";
import { DIFF_PREVIEW_MAX_BYTES, MARKDOWN_PREVIEW_MAX_BYTES, type PreviewResult } from "@/shell/display/preview-parser";
import { sourceDiffBatches, useSourceDiffBatches, type SourceDiffBatch } from "@/features/workspace-display/source-diff-batches";
import { isPlainTextPath } from "@/features/workspace-display/path-to-viewer";
import { useRegisterViewerActions, useRegisterViewerNav, useViewerDetailReporter } from "@/shell/workspace-stage/viewer-item-context";
import { usePreviewParser } from "./use-preview-parser";
import { useRetainedSurfaceActive } from "../../kit";
import { Button, CHAT_TEXT, Icons, Notice } from "../../kit";
import { alpha, font, look, mixOklch, derive, useTokens, type Tokens, fontSize, radius } from "../../theme";
import { Markdown, markdownBlockGap } from "../../chat/Markdown";
import { rune } from "../../chat/engine";
import { useMarkdownAssets, type MarkdownAssets } from "./use-markdown-assets";
import { anchorChunk, splitMarkdownDocument, type MarkdownDocument } from "./markdown-document";
import { lazyScreen } from "../../kit/lazy";
import { useViewport } from "../../kit/viewport";

export const MediaTabContent = lazyScreen(() => import("./media-tab/MediaTabContent"), (module) => module.MediaTabContent);
export { PreviewEmpty, PreviewProblem } from "./preview-states";
import { PreviewEmpty, PreviewProblem } from "./preview-states";
import { onPhone, useViewerInsets } from "../phone";

const fileName = (filePath: string): string => filePath.split(/[\\/]/).pop() ?? filePath;

const previewLook = (t: Tokens) =>
  derive(t, "display-file-preview", (t) => ({
    markerRule: mixOklch(t.c.borderBase, 55, "transparent"),
    add: mixOklch(t.vars["--diff-add"] ?? t.c.success, 13, "transparent"),
    addText: t.vars["--diff-add"] ?? t.c.success,
    del: mixOklch(t.vars["--diff-delete"] ?? t.c.destructive, 13, "transparent"),
    delText: t.vars["--diff-delete"] ?? t.c.destructive,
    navHover: mixOklch(t.c.foreground, 5, "transparent"),
    navCurrent: mixOklch(t.c.foreground, 8, "transparent"),
    cellEdge: alpha(t.c.border, 0.45),
    rowEdge: alpha(t.c.border, 0.38),
    headerFill: mixOklch(t.c.background, 92, t.c.foreground),
    rowHover: alpha(t.c.foreground, 0.04),
    buttonBorder: mixOklch(t.c.borderBase, 60, "transparent"),
  }));

function PreviewHeader({ id, eyebrow, title, tooltip, actions, status }: { id: string; eyebrow: string; title: string; tooltip?: string; actions?: { label: string; run: () => void }[]; status?: string | null }) {
  const t = useTokens();
  return (
    <row id={`${id}-header`} shrink={false} align="center" gap={12} minH={46} px={2} pb={10}>
      <col grow={1} minW={0} gap={2}>
        <text size={fontSize["2xs"]} weight={600} tracking={0.8} textCase="upper" color={t.c.textWeak}>
          {eyebrow}
        </text>
        <text {...look(fontSize.base, 600, { lh: 1.25 })} color={t.c.textStrong} nowrap truncate title={tooltip}>
          {title}
        </text>
      </col>
      {actions?.length ? (
        <row shrink={false} gap={6} align="center" justify="end" wrap>
          {actions.map((action) => (
            <Button key={action.label} id={`${id}-${action.label.toLowerCase()}`} size="sm" onPress={action.run}>
              {action.label}
            </Button>
          ))}
          {status ? (
            <text {...look(fontSize.xs, 400)} color={t.c.textWeak}>
              {status}
            </text>
          ) : null}
        </row>
      ) : null}
    </row>
  );
}

const richPad = (w: number) => Math.round(Math.min(24, Math.max(16, w * 0.02)));

function Rich({ id, pad = 12, children, fill }: { id: string; pad?: number | "rich"; children: ReactNode; fill?: string }) {
  const rich = useViewport(richPad, pad === "rich");
  const around = pad === "rich" ? rich : pad;
  return (
    <col id={id} grow={1} minH={0} w="full" pad={around} pt={pad === "rich" ? 12 : around} clip={0} fill={fill}>
      {children}
    </col>
  );
}

function LimitNotice() {
  const t = useT();
  return (
    <box pt={8} px={2}>
      <Notice id="display-preview-limited" icon={Icons.stella.AlertCircle} size="sm">
        {t("shell.display.preview.limited")}
      </Notice>
    </box>
  );
}

function Loading({ label }: { label: string }) {
  const tk = useTokens();
  return (
    <col grow={1} center>
      <text {...look(fontSize.base, 400)} color={tk.c.textWeak}>
        {label}
      </text>
    </col>
  );
}

export const UrlTabContent = ({ url, title }: { url: string; title: string }) => {
  const t = useT();
  const tk = useTokens();
  const [reloadKey, setReloadKey] = useState(0);
  const phone = onPhone();
  return (
    <Rich id="display-url" pad={0} fill={tk.c.surfaceBase}>
      {phone ? null : (
        <col px={12} pt={12}>
          <PreviewHeader
            id="display-url"
            eyebrow={t("shell.display.url.eyebrow")}
            title={title}
            tooltip={url}
            actions={[
              { label: t("shell.display.url.reload"), run: () => setReloadKey((value) => value + 1) },
              { label: t("shell.display.url.openInBrowser"), run: () => openExternalUrl(url) },
            ]}
          />
        </col>
      )}
      <webview key={reloadKey} id={`display-url-view-${reloadKey}`} url={url} grow={1} minH={0} w="full" />
    </Rich>
  );
};

const OfficeArtifactPanel = lazyScreen(() => import("./office-artifact-panel"), (module) => module.OfficeArtifactPanel);

export const OfficeTabContent = ({ previewRef }: { previewRef: OfficePreviewRef }) => (
  <Rich id="display-office" pad="rich">
    <OfficeArtifactPanel previewRef={previewRef} />
  </Rich>
);

export const OfficeFileTabContent = ({ filePath, title }: { filePath: string; title?: string; refreshToken?: number }) => {
  const t = useT();
  const cloudSource = useContext(DisplayFileSourceContext);
  const [previewRef, setPreviewRef] = useState<OfficePreviewRef | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setPreviewRef(null);
    setError(null);
    if (cloudSource) {
      setError(t("shell.display.office.driveUnavailable"));
      return;
    }
    const api = window.desktop?.officePreview;
    if (typeof api?.start !== "function") {
      setError(t("shell.display.office.desktopRequired"));
      return;
    }
    void api
      .start(filePath)
      .then((ref) => {
        if (!cancelled) setPreviewRef(title ? { ...ref, title } : ref);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError((caught instanceof Error ? caught.message : String(caught)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/u, ""));
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, title, cloudSource, attempt, t]);

  if (previewRef) return <OfficeTabContent previewRef={previewRef} />;
  return (
    <Rich id="display-office-file" pad="rich">
      {error ? <PreviewProblem error={error} onRetry={cloudSource ? undefined : () => setAttempt((value) => value + 1)} /> : <Loading label={t("shell.display.office.preparing")} />}
    </Rich>
  );
};

const TABLE_ROW = 32;
const TABLE_COLUMN = 160;
const TABLE_ROW_OVERSCAN = 16;
const TABLE_ROW_HYSTERESIS = 4;
const TABLE_COL_OVERSCAN = 4;
const TABLE_COL_HYSTERESIS = 2;
const TABLE_HEADER_LOOK = look(fontSize.sm, 600, { lh: 17 / 12 });
const TABLE_CELL_LOOK = look(fontSize.sm, 400, { lh: 17 / 12 });
const EMPTY_ROWS: string[][] = [];

export const DelimitedTableTabContent = (props: { filePath: string; title?: string }) => {
  const [attempt, setAttempt] = useState(0);
  return <DelimitedTableView key={attempt} {...props} onRetry={() => setAttempt((value) => value + 1)} />;
};

const TableCell = memo(function TableCell({
  value,
  width,
  strong,
  border,
  color,
}: {
  value: string;
  width: number;
  strong: boolean;
  border: string;
  color: string;
}) {
  return (
    <box w={width} h={TABLE_ROW} px={9} align="center" shrink={false} borderSides={[0, 1, 0, 0]} border={border}>
      <text {...(strong ? TABLE_HEADER_LOOK : TABLE_CELL_LOOK)} color={color} nowrap truncate>
        {value}
      </text>
    </box>
  );
});

const TableRow = memo(function TableRow({
  index,
  row,
  colStart,
  colEnd,
  columnW,
  cellEdge,
  rowEdge,
  rowHover,
  color,
}: {
  index: number;
  row: string[];
  colStart: number;
  colEnd: number;
  columnW: number;
  cellEdge: string;
  rowEdge: string;
  rowHover: string;
  color: string;
}) {
  const cells = [];
  for (let i = colStart; i < colEnd; i += 1) {
    cells.push(<TableCell key={i} value={row[i] ?? ""} width={columnW} strong={false} border={cellEdge} color={color} />);
  }
  return (
    <row id={`display-table-row-${index}`} h={TABLE_ROW} shrink={false} pl={colStart * columnW} hoverFill={rowHover} borderSides={[0, 0, 1, 0]} border={rowEdge}>
      {cells}
    </row>
  );
});

function DelimitedTableView({ filePath, title, onRetry }: { filePath: string; title?: string; onRetry: () => void }) {
  const t = useT();
  const tk = useTokens();
  const l = previewLook(tk);
  const { bytes, error, loading, missing, truncated } = useDisplayFileBytes(filePath, t("shell.display.spreadsheet.desktopRequired"), undefined, undefined, DELIMITED_PREVIEW_MAX_BYTES);
  const delimiter: "," | "\t" = filePath.toLowerCase().endsWith(".tsv") ? "\t" : ",";
  const request = useMemo(() => (bytes ? { kind: "table" as const, bytes, delimiter, truncated } : null), [bytes, delimiter, truncated]);
  const parsed = usePreviewParser(request);
  const rows = parsed?.result?.rows ?? EMPTY_ROWS;
  const columnCount = useMemo(() => {
    let max = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const len = rows[i]!.length;
      if (len > max) max = len;
    }
    return max;
  }, [rows]);
  const header = rows[0] ?? [];
  const body = useMemo(() => rows.slice(1), [rows]);
  const { actionStatus, handleSave, handleCopy } = useFilePreviewActions({ sourcePath: filePath, suggestedName: title ?? fileName(filePath) ?? "data.csv" });
  // A phone's viewer has its own bar (the file's name and its menu, which copies): the table fills
  // the screen between the status bar and that bar, as the Markdown viewer's page does.
  const phone = onPhone();
  const insets = useViewerInsets();
  useRegisterViewerActions(!missing && rows.length > 0 ? { copyLabel: t("shell.display.filePreview.copy"), copy: handleCopy } : null);
  const [tableW, setTableW] = useState(0);
  const columnW = Math.max(TABLE_COLUMN, columnCount > 0 ? tableW / columnCount : 0);

  const initialColCount = Math.max(12, Math.ceil((tableW || 960) / columnW) + TABLE_COL_OVERSCAN);
  const [windowRange, setWindowRange] = useState(() => ({
    rowStart: 0,
    rowEnd: 36,
    colStart: 0,
    colEnd: 16,
  }));

  const rowStart = Math.min(windowRange.rowStart, body.length);
  const rowEnd = Math.min(Math.max(windowRange.rowEnd, Math.min(body.length, 36)), body.length);
  const colStart = Math.min(windowRange.colStart, columnCount);
  const colEnd = Math.min(Math.max(windowRange.colEnd, Math.min(columnCount, initialColCount)), columnCount);

  const onTableScroll = useCallback(
    (pos: { x: number; y: number; viewport: [number, number] }) => {
      const viewH = pos.viewport[1] > 0 ? pos.viewport[1] : 480;
      const viewW = pos.viewport[0] > 0 ? pos.viewport[0] : (tableW || 960);
      const visRowStart = Math.max(0, Math.floor((pos.y - TABLE_ROW) / TABLE_ROW));
      const visRowEnd = Math.min(body.length, visRowStart + Math.ceil(viewH / TABLE_ROW) + 1);
      const visColStart = Math.max(0, Math.floor(pos.x / columnW));
      const visColEnd = Math.min(columnCount, visColStart + Math.ceil(viewW / columnW) + 1);

      setWindowRange((prev) => {
        const curRowEnd = Math.min(Math.max(prev.rowEnd, Math.min(body.length, 36)), body.length);
        const curColEnd = Math.min(Math.max(prev.colEnd, Math.min(columnCount, initialColCount)), columnCount);
        const rowsOk =
          (prev.rowStart === 0 || visRowStart >= prev.rowStart + TABLE_ROW_HYSTERESIS) &&
          (curRowEnd >= body.length || visRowEnd <= curRowEnd - TABLE_ROW_HYSTERESIS);
        const colsOk =
          (prev.colStart === 0 || visColStart >= prev.colStart + TABLE_COL_HYSTERESIS) &&
          (curColEnd >= columnCount || visColEnd <= curColEnd - TABLE_COL_HYSTERESIS);
        if (rowsOk && colsOk) return prev;
        return {
          rowStart: Math.max(0, visRowStart - TABLE_ROW_OVERSCAN),
          rowEnd: Math.min(body.length, visRowEnd + TABLE_ROW_OVERSCAN),
          colStart: Math.max(0, visColStart - TABLE_COL_OVERSCAN),
          colEnd: Math.min(columnCount, visColEnd + TABLE_COL_OVERSCAN),
        };
      });
    },
    [body.length, columnCount, columnW, initialColCount, tableW],
  );

  const headerCells = [];
  for (let i = colStart; i < colEnd; i += 1) {
    headerCells.push(
      <TableCell
        key={i}
        value={header[i] || t("shell.display.spreadsheet.column", { index: i + 1 })}
        width={columnW}
        strong
        border={l.cellEdge}
        color={tk.c.textStrong}
      />,
    );
  }

  const visibleRows = [];
  for (let r = rowStart; r < rowEnd; r += 1) {
    visibleRows.push(
      <TableRow
        key={r}
        index={r}
        row={body[r]!}
        colStart={colStart}
        colEnd={colEnd}
        columnW={columnW}
        cellEdge={l.cellEdge}
        rowEdge={l.rowEdge}
        rowHover={l.rowHover}
        color={tk.c.foreground}
      />,
    );
  }

  return (
    <Rich id="display-table" pad={phone ? 0 : 12}>
      {phone ? null : (
        <PreviewHeader
          id="display-table"
          eyebrow={t("shell.display.spreadsheet.eyebrow")}
          title={title ?? fileName(filePath) ?? t("shell.display.spreadsheet.eyebrow")}
          tooltip={filePath}
          actions={missing ? undefined : [
            { label: t("shell.display.filePreview.save"), run: handleSave },
            { label: t("shell.display.filePreview.copy"), run: handleCopy },
          ]}
          status={actionStatus}
        />
      )}
      <col grow={phone ? 1 : 0} shrink minH={0} pt={phone ? insets.top + 10 : 0} px={phone ? 12 : 0} pb={phone ? insets.bottom + 24 : 0}>
      {error || parsed?.error ? (
        <PreviewProblem error={error || parsed?.error} missing={missing} onRetry={missing ? undefined : onRetry} />
      ) : loading || (request && !parsed) ? (
        <Loading label={t("common.loading")} />
      ) : rows.length === 0 ? (
        <PreviewEmpty title={t("shell.display.preview.emptyTitle")} />
      ) : (
        <col id="display-table-scroll" shrink minH={0} h={(phone ? (body.length + 1) * TABLE_ROW : Math.min(480, (body.length + 1) * TABLE_ROW)) + 2} pad={1} scrollX scrollY fill={tk.c.card} border={tk.c.border} radius={radius.md} clip={radius.md} onSize={(r) => setTableW((w) => (Math.abs(w - (r.w - 2)) < 0.5 ? w : r.w - 2))} onScroll={onTableScroll}>
          <col w={columnCount * columnW}>
            <row sticky="top" fill={l.headerFill} pl={colStart * columnW} borderSides={[0, 0, 1, 0]} border={l.rowEdge}>
              {headerCells}
            </row>
            <col id="display-table-rows">
              {rowStart > 0 ? <box h={rowStart * TABLE_ROW} shrink={false} /> : null}
              {visibleRows}
              {rowEnd < body.length ? <box h={(body.length - rowEnd) * TABLE_ROW} shrink={false} /> : null}
            </col>
          </col>
        </col>
      )}
      {parsed?.result?.limited ? <LimitNotice /> : null}
      </col>
    </Rich>
  );
}

const PdfViewerCard = lazyScreen(() => import("./PdfViewerCard"), (module) => module.PdfViewerCard);

export const preloadPdfViewer = () => void PdfViewerCard.preload();
export const preloadMarkdownViewer = () => {};

export const PdfTabContent = ({ filePath, title }: { filePath: string; title?: string }) => {
  const t = useT();
  const reportDetail = useViewerDetailReporter();
  const onPageChange = useCallback((page: number, total: number) => reportDetail(total > 1 ? t("shell.display.pdf.pageDetail", { page }) : null), [reportDetail, t]);
  return (
    // A phone's pages fill the sheet edge to edge: zoomed in, they reach the screen's sides.
    <Rich id="display-pdf" pad={onPhone() ? 0 : 12}>
      <PdfViewerCard filePath={filePath} title={title} pageRail onPageChange={onPageChange} />
    </Rich>
  );
};

const DOCUMENT_TEXT = { ...CHAT_TEXT, lineHeight: 1.7 };
const DOCUMENT_PLAIN_TEXT_FROM = 200_000;

const pathKey = (filePath: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < filePath.length; i++) h = Math.imul(h ^ filePath.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};

const MarkdownDocumentBody = memo(function MarkdownDocumentBody({ filePath, document, scrollId, assets }: { assets?: MarkdownAssets; filePath: string; document: MarkdownDocument; scrollId: string }) {
  const tk = useTokens();
  const [textW, setTextW] = useState(0);
  const anyTable = useMemo(() => document.chunks.some((chunk) => chunk.hasTable), [document]);
  const rowKey = useMemo(() => `mdoc-${pathKey(filePath)}`, [filePath]);
  const estimate = useMemo(() => {
    const chars = document.chunks.reduce((sum, chunk) => sum + chunk.size, 0) / Math.max(1, document.chunks.length);
    return Math.max(80, Math.round((chars / 90) * DOCUMENT_TEXT.size * DOCUMENT_TEXT.lineHeight));
  }, [document]);
  const onAnchor = useCallback(
    (fragment: string) => {
      const index = anchorChunk(document, fragment);
      if (index !== null) void rune().scroll.toKey(scrollId, `${rowKey}-${index}`, 0);
    },
    [document, rowKey, scrollId],
  );
  return (
    <col w="full" maxW={760} selectionGroup onSize={anyTable ? (size) => setTextW(size.w) : undefined}>
      <list w="full" estimate={estimate} overscan={[2, 4]} growth={false}>
        {document.chunks.map((chunk, index) => (
          <col key={index} id={`${rowKey}-${index}`} w="full" pt={index === 0 ? 0 : markdownBlockGap(tk, DOCUMENT_TEXT, document.chunks[index - 1]!.last, chunk.first)}>
            <Markdown
              text={chunk.text}
              documentAssets={assets}
              cacheKey={`document:${filePath}:${index}`}
              chat={DOCUMENT_TEXT}
              plainTextFrom={DOCUMENT_PLAIN_TEXT_FROM}
              textWidth={chunk.hasTable && textW > 0 ? textW : undefined}
              onAnchor={onAnchor}
              joinSelection
            />
          </col>
        ))}
      </list>
    </col>
  );
});

export const MarkdownTabContent = (props: { filePath: string; title?: string }) => {
  const [attempt, setAttempt] = useState(0);
  return <MarkdownView key={attempt} {...props} onRetry={() => setAttempt((value) => value + 1)} />;
};

function MarkdownView({ filePath, title, onRetry }: { filePath: string; title?: string; onRetry: () => void }) {
  const t = useT();
  const tk = useTokens();
  const phone = onPhone();
  const insets = useViewerInsets();
  const plainText = isPlainTextPath(filePath);
  const { bytes, error, loading, missing, truncated } = useDisplayFileBytes(filePath, t("shell.display.markdown.desktopRequired"), undefined, undefined, MARKDOWN_PREVIEW_MAX_BYTES);
  const request = useMemo(() => (bytes ? { kind: "markdown" as const, bytes, truncated } : null), [bytes, truncated]);
  const parsed = usePreviewParser(request);
  const markdown = parsed?.result?.text ?? "";
  const published = useContext(DisplayFileSourceContext)?.publishedDocument;
  const assets = useMarkdownAssets(markdown);
  const document = useMemo(() => assets ? splitMarkdownDocument(assets.text) : parsed?.result?.document, [assets, parsed]);
  const scrollId = useMemo(() => `display-markdown-viewer-${pathKey(filePath)}`, [filePath]);
  const { actionStatus, handleSave, handleCopy } = useFilePreviewActions({
    sourcePath: filePath,
    ...(parsed?.result && !parsed.result.limited ? { copyText: markdown } : {}),
    suggestedName: title ?? fileName(filePath) ?? "document.md",
  });
  useRegisterViewerActions(
    !missing && markdown.length > 0
      ? {
          copyLabel: t("shell.display.filePreview.copy"),
          copy: handleCopy,
        }
      : null,
  );
  return (
    <Rich id="display-markdown" pad={phone ? 0 : 12}>
      <col w="full" maxW={1040} selfAlign="center" grow={1} minH={0}>
        {phone ? null : (
          <PreviewHeader
            id="display-markdown"
            eyebrow={plainText ? t("shell.display.markdown.textEyebrow") : t("shell.display.markdown.eyebrow")}
            title={title ?? fileName(filePath) ?? t("shell.display.markdown.eyebrow")}
            tooltip={filePath}
            actions={missing ? undefined : [
              { label: t("shell.display.filePreview.save"), run: handleSave },
              { label: t("shell.display.filePreview.copy"), run: handleCopy },
            ]}
            status={actionStatus}
          />
        )}
        <col id={scrollId} grow={1} minH={0} scrollY pt={phone ? insets.top + 10 : 18} px={phone ? 16 : 20} pb={phone ? insets.bottom + 24 : 24}>
          {error || parsed?.error ? (
            <PreviewProblem error={error || parsed?.error} missing={missing} onRetry={missing ? undefined : onRetry} />
          ) : loading || (request && !parsed) || (published && !!markdown.trim() && !plainText && !assets) ? (
            <Loading label={t("shell.display.filePreview.loading")} />
          ) : markdown.trim().length === 0 || (!plainText && !document) ? (
            <PreviewEmpty title={t("shell.display.preview.emptyTitle")} />
          ) : plainText ? (
            <text size={fontSize.sm} lineHeight={20} family={font.mono} color={tk.c.textBase} selectable>
              {markdown}
            </text>
          ) : (
            <MarkdownDocumentBody assets={assets} filePath={filePath} document={document!} scrollId={scrollId} />
          )}
        </col>
        {parsed?.result?.limited ? <LimitNotice /> : null}
      </col>
    </Rich>
  );
}

const DIFF_ROW = 18.6;
const DIFF_HEADER_H = 32;
const DIFF_LINE_H = 18;
const DIFF_OVERSCAN = 28;
const DIFF_HYSTERESIS = 8;

const findOffsetIndex = (offsets: Float64Array, targetY: number, count: number): number => {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= targetY) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const DiffLineRow = memo(function DiffLineRow({
  id,
  line,
}: {
  id: string;
  line: PreviewResult["lines"][number];
}) {
  const tk = useTokens();
  const l = previewLook(tk);
  if (line.kind === "header") {
    return (
      <row id={id} h={DIFF_HEADER_H} shrink={false} align="center" px={10} borderSides={[0, 0, 1, 0]} border={tk.c.borderBase} fill={tk.c.card}>
        <text size={fontSize.sm} weight={600} family={font.mono} color={tk.c.textStrong} nowrap truncate>
          {line.text}
        </text>
      </row>
    );
  }
  return (
    <row id={id} h={DIFF_LINE_H} shrink={false} align="center" fill={line.kind === "add" ? l.add : line.kind === "delete" ? l.del : undefined}>
      <box w={28} shrink={false} center borderSides={[0, 1, 0, 0]} border={l.markerRule}>
        <text size={fontSize.xs} lineHeight={17} family={font.mono} color={line.kind === "add" ? l.addText : line.kind === "delete" ? l.delText : tk.c.textWeak}>
          {line.kind === "add" ? "+" : line.kind === "delete" ? "-" : line.kind === "meta" ? "@" : " "}
        </text>
      </box>
      <text size={fontSize.xs} lineHeight={17} family={font.mono} color={tk.c.textBase} px={10} nowrap selectable>
        {line.text || " "}
      </text>
    </row>
  );
});

const DiffRows = memo(function DiffRows({ id, preview }: { id: string; preview: PreviewResult }) {
  const lines = preview.lines;
  const offsets = useMemo(() => {
    const arr = new Float64Array(lines.length + 1);
    let y = 0;
    for (let i = 0; i < lines.length; i += 1) {
      arr[i] = y;
      y += lines[i]!.kind === "header" ? DIFF_HEADER_H : DIFF_LINE_H;
    }
    arr[lines.length] = y;
    return arr;
  }, [lines]);
  const totalHeight = offsets[lines.length] ?? 0;

  const [range, setRange] = useState(() => ({ start: 0, end: 72 }));
  const start = Math.min(range.start, lines.length);
  const end = Math.min(Math.max(range.end, Math.min(lines.length, 72)), lines.length);

  const onDiffScroll = useCallback(
    (pos: { y: number; viewport: [number, number] }) => {
      const viewH = pos.viewport[1] > 0 ? pos.viewport[1] : 480;
      const scrollY = Math.max(0, pos.y - 10);
      const visStart = findOffsetIndex(offsets, scrollY, lines.length);
      const visEnd = Math.min(lines.length, findOffsetIndex(offsets, scrollY + viewH, lines.length) + 1);
      setRange((prev) => {
        const curEnd = Math.min(Math.max(prev.end, Math.min(lines.length, 72)), lines.length);
        const ok =
          (prev.start === 0 || visStart >= prev.start + DIFF_HYSTERESIS) &&
          (curEnd >= lines.length || visEnd <= curEnd - DIFF_HYSTERESIS);
        if (ok) return prev;
        return {
          start: Math.max(0, visStart - DIFF_OVERSCAN),
          end: Math.min(lines.length, visEnd + DIFF_OVERSCAN),
        };
      });
    },
    [lines.length, offsets],
  );

  const visible = [];
  for (let i = start; i < end; i += 1) {
    visible.push(<DiffLineRow key={i} id={`${id}-line-${i}`} line={lines[i]!} />);
  }
  const topH = offsets[start] ?? 0;
  const bottomH = Math.max(0, totalHeight - (offsets[end] ?? totalHeight));

  return (
    <>
      <col id={`${id}-scroll`} shrink={false} h={Math.min(480, Math.max(totalHeight + 20, lines.length * DIFF_ROW + 20))} scrollY scrollX pad={10} onScroll={onDiffScroll}>
        <col id={`${id}-lines`}>
          {topH > 0 ? <box h={topH} shrink={false} /> : null}
          {visible}
          {bottomH > 0 ? <box h={bottomH} shrink={false} /> : null}
        </col>
      </col>
      {preview.limited ? <LimitNotice /> : null}
    </>
  );
});

type SourceDiffPayload = Extract<DisplayPayload, { kind: "source-diff" }>;

function ParsedDiff({ id, parsed }: { id: string; parsed: ReturnType<typeof usePreviewParser> }) {
  const t = useT();
  if (parsed?.error) return <PreviewProblem error={parsed.error} size="compact" />;
  if (!parsed?.result) return <Loading label={t("shell.display.filePreview.loading")} />;
  if (!parsed.result.lines.length && !parsed.result.limited) return <PreviewEmpty motif="changes" size="compact" title={t("shell.display.diff.noChangesTitle")} />;
  return <DiffRows id={id} preview={parsed.result} />;
}

function SourceDiffPatchBlock({ patch, id }: { patch: string; id: string }) {
  const request = useMemo(() => ({ kind: "diff" as const, patch: patch.slice(0, DIFF_PREVIEW_MAX_BYTES), filePath: "", truncated: patch.length > DIFF_PREVIEW_MAX_BYTES }), [patch]);
  return <ParsedDiff id={id} parsed={usePreviewParser(request)} />;
}

function SourceDiffFileBytesBlock({ filePath, id }: { filePath: string; id: string }) {
  const t = useT();
  const { bytes, error, missing, truncated } = useDisplayFileBytes(filePath, t("shell.display.diff.desktopRequired"), undefined, undefined, DIFF_PREVIEW_MAX_BYTES);
  const request = useMemo(() => (bytes ? { kind: "diff" as const, bytes, filePath, truncated } : null), [bytes, filePath, truncated]);
  const parsed = usePreviewParser(request);
  if (error) return <PreviewProblem error={error} missing={missing} size="compact" />;
  return <ParsedDiff id={id} parsed={parsed} />;
}

function SourceDiffFileBlock({ payload, id }: { payload: SourceDiffPayload; id: string }) {
  if (payload.patch && payload.patch.trim().length > 0) return <SourceDiffPatchBlock patch={payload.patch} id={id} />;
  return <SourceDiffFileBytesBlock filePath={payload.filePath} id={id} />;
}

const formatRelativeTime = (timestamp: number, now: number, t: ReturnType<typeof useT>): string => {
  const delta = Math.max(0, now - timestamp);
  if (delta < 45_000) return t("shell.display.diff.justNow");
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return t("shell.display.diff.minutesShort", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("shell.display.diff.hoursShort", { count: hours });
  return t("shell.display.diff.daysShort", { count: Math.round(hours / 24) });
};

const useNowTick = (intervalMs: number, active: boolean): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, active]);
  return now;
};

function SourceDiffBatchFooter({ batches, activeBatchId, active }: { batches: ReadonlyArray<SourceDiffBatch>; activeBatchId: string | null; active: boolean }) {
  const tk = useTokens();
  const t = useT();
  const tPlural = useTPlural();
  const l = previewLook(tk);
  const showFooter = batches.length > 1;
  const now = useNowTick(30_000, active && showFooter);
  if (!showFooter) return null;
  return (
    <row shrink={false} gap={6} pt={10} wrap>
      {batches.map((batch) => {
        const isActive = batch.id === activeBatchId;
        const label = batch.label ?? tPlural("shell.display.diff.batchFiles", batch.payloads.length);
        return (
          <row
            key={batch.id}
            id={`display-diff-batch-${batch.id}`}
            role="button"
            selected={isActive}
            title={batch.payloads.filter((entry): entry is SourceDiffPayload => entry.kind === "source-diff").map((entry) => entry.filePath).join("\n")}
            gap={6}
            px={9}
            py={4}
            radius={radius.full}
            align="center"
            fill={isActive ? l.navCurrent : undefined}
            hover={l.navHover}
            border={l.buttonBorder}
            onPress={() => sourceDiffBatches.select(batch.id)}
          >
            <text {...look(fontSize.xs, 500)} color={isActive ? tk.c.textStrong : tk.c.textBase}>
              {label}
            </text>
            <text {...look(fontSize.xs, 400)} color={tk.c.textWeak}>
              {formatRelativeTime(batch.createdAt, now, t)}
            </text>
          </row>
        );
      })}
    </row>
  );
}

function SourceDiffBatchFiles({ payloads, wide }: { payloads: SourceDiffPayload[]; wide: boolean }) {
  const tk = useTokens();
  const t = useT();
  const tPlural = useTPlural();
  const l = previewLook(tk);
  const [current, setCurrent] = useState<string | null>(payloads[0]?.filePath ?? null);
  const reportDetail = useViewerDetailReporter();
  useEffect(() => {
    reportDetail(current && payloads.length > 1 ? fileName(current) : null);
  }, [current, payloads.length, reportDetail]);
  const currentIndex = Math.max(0, payloads.findIndex((payload) => payload.filePath === current));
  const jumpTo = useCallback((filePath: string) => {
    setCurrent(filePath);
    void stella.engine.scroll.intoView(`display-diff-file-${filePath}`).catch(() => {});
  }, []);
  useRegisterViewerNav(
    payloads.length > 1
      ? {
          canPrevious: currentIndex > 0,
          canNext: currentIndex < payloads.length - 1,
          previous: () => {
            const target = payloads[currentIndex - 1];
            if (target) jumpTo(target.filePath);
          },
          next: () => {
            const target = payloads[currentIndex + 1];
            if (target) jumpTo(target.filePath);
          },
          previousLabel: t("shell.display.diff.previousFile"),
          nextLabel: t("shell.display.diff.nextFile"),
        }
      : null,
  );
  const blocks = (
    <col id="display-diff-files" grow={1} minW={0} minH={0} scrollY gap={10}>
      {payloads.map((payload) => (
        <col key={payload.filePath} id={`display-diff-file-${payload.filePath}`} shrink={false} border={tk.c.borderBase} radius={radius.lg} clip={radius.lg}>
          <SourceDiffFileBlock payload={payload} id={`display-diff-${payload.filePath}`} />
        </col>
      ))}
    </col>
  );
  if (payloads.length <= 1) return blocks;
  return (
    <row grow={1} minH={0} gap={12}>
      {wide ? (
        <col role="navigation" label={t("shell.display.diff.changedFiles")} w={196} shrink={false} gap={1} minH={0} scrollY>
          <text {...look(fontSize.xs, 400)} color={tk.c.textWeak} pt={4} px={8} pb={8}>
            {tPlural("shell.display.diff.filesChanged", payloads.length)}
          </text>
          {payloads.map((payload) => (
            <box
              key={payload.filePath}
              id={`display-diff-nav-${payload.filePath}`}
              role="button"
              selected={payload.filePath === current}
              title={payload.filePath}
              py={6}
              px={8}
              radius={radius.sm}
              fill={payload.filePath === current ? l.navCurrent : undefined}
              hover={l.navHover}
              onPress={() => jumpTo(payload.filePath)}
            >
              <text size={fontSize.xs} family={font.mono} color={payload.filePath === current ? tk.c.textStrong : tk.c.textBase} nowrap truncate>
                {fileName(payload.filePath)}
              </text>
            </box>
          ))}
        </col>
      ) : null}
      {blocks}
    </row>
  );
}

export const SourceDiffTabContent = () => {
  const t = useT();
  const tPlural = useTPlural();
  const active = useRetainedSurfaceActive();
  const { batches, activeBatchId } = useSourceDiffBatches();
  const [width, setWidth] = useState(0);
  const activeBatch = useMemo(() => (batches.length === 0 ? null : (batches.find((entry) => entry.id === activeBatchId) ?? batches[0]!)), [batches, activeBatchId]);
  const activePayloads = useMemo(
    () => (activeBatch ? activeBatch.payloads.filter((payload): payload is SourceDiffPayload => payload.kind === "source-diff") : []),
    [activeBatch],
  );
  const headerLabel = activeBatch
    ? activeBatch.payloads.length === 1
      ? activeBatch.payloads[0]!.kind === "source-diff"
        ? (fileName((activeBatch.payloads[0] as SourceDiffPayload).filePath) ?? t("shell.display.diff.changes"))
        : t("shell.display.diff.changes")
      : tPlural("shell.display.diff.filesChanged", activeBatch.payloads.length)
    : t("shell.display.diff.codeChanges");
  return (
    <Rich id="display-diff">
      <col w="full" maxW={1040} selfAlign="center" grow={1} minH={0} onSize={(r) => setWidth(r.w)}>
        <PreviewHeader id="display-diff" eyebrow={t("shell.display.diff.changes")} title={headerLabel} tooltip={headerLabel} />
        <col grow={1} minH={0}>
          {!activeBatch ? (
            <PreviewEmpty motif="changes" title={t("shell.display.diff.emptyTitle")} body={t("shell.display.diff.emptyBody")} />
          ) : (
            <SourceDiffBatchFiles key={activeBatch.id} payloads={activePayloads} wide={width > 620} />
          )}
        </col>
        <SourceDiffBatchFooter batches={batches} activeBatchId={activeBatchId} active={active} />
      </col>
    </Rich>
  );
};

const TrashTab = lazyScreen(() => import("./TrashTabContent"), (module) => module.TrashTabContent);
export const TrashTabContent = () => <TrashTab />;
