import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { steadyNow } from "@stella/contracts/server-clock";
import { useFilePreviewActions } from "@/features/chat/hooks/use-file-preview-actions";
import { useOptionalUiState } from "@/context/ui-state";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import { getViewerViewState, patchViewerViewState } from "@/features/workspace-display/tab-store";
import { useRegisterViewerNav, ViewerItemContext } from "@/shell/workspace-stage/viewer-item-context";
import { useDisplayFileBytes } from "@/shared/hooks/use-display-file-data";
import { useT } from "@/shared/i18n";
import { useRetainedSurfaceActive } from "../../kit";
import { fontSize, look, useTokens } from "../../theme";
import { FilePreviewCardShell } from "../../chat/FilePreviewCardShell";
import type { WebviewMessage, WebviewRequest } from "../../../host/rune-jsx/props";
import { PreviewBoundary, PreviewProblem } from "./preview-states";
import { nativePdf, PdfPanel } from "./PdfPanel";
import { PDF_SCHEME, pdfjsAsset, pdfPageHtml, pdfPageTheme, pdfViewerUrl, readLocalPdfRange } from "./pdf-page";

type PdfViewerCardProps = {
  filePath: string;
  title?: string;
  pageRail?: boolean;
  onPageChange?: (page: number, total: number) => void;
};

type LoadStatus = "loading" | "ready" | "error";

const PROTOCOLS = [PDF_SCHEME];
const PDF_STREAM_THRESHOLD_BYTES = 2 * 1024 * 1024;
const PDF_STREAM_MAX_BYTES = 200 * 1024 * 1024;
const PDF_STREAM_RECHECK_MS = 1500;

type StreamProbe =
  | { mode: "pending" }
  | { mode: "buffered" }
  | { mode: "stream"; sizeBytes: number; modifiedAt: number | null; revision: number };

export function PdfViewerCard(props: PdfViewerCardProps) {
  const [attempt, setAttempt] = useState(0);
  return (
    <PreviewBoundary key={props.filePath}>
      {nativePdf() ? (
        <PdfPanel key={attempt} {...props} onRetry={() => setAttempt((value) => value + 1)} />
      ) : (
        <PdfViewerCardSwitch key={attempt} {...props} onRetry={() => setAttempt((value) => value + 1)} />
      )}
    </PreviewBoundary>
  );
}

function PdfViewerCardSwitch(props: PdfViewerCardProps & { onRetry: () => void }) {
  const source = useContext(DisplayFileSourceContext);
  const uiState = useOptionalUiState();
  const active = useRetainedSurfaceActive();
  const conversationId = uiState?.state.conversationId ?? null;
  const canProbeStream = !source && typeof window !== "undefined" && typeof window.desktop?.display?.statPath === "function";
  const [probe, setProbe] = useState<StreamProbe>(() => (canProbeStream ? { mode: "pending" } : { mode: "buffered" }));
  const checkedAtRef = useRef(0);
  const staleProbeInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runStreamCheck = useCallback(
    (isCancelled: () => boolean) => {
      if (!canProbeStream) return;
      checkedAtRef.current = steadyNow();
      void window.desktop!.display.statPath(props.filePath, { conversationId }).then(
        (result) => {
          staleProbeInFlightRef.current = false;
          if (isCancelled()) return;
          if (
            !result ||
            result.kind !== "file" ||
            result.deviceId ||
            result.deviceName ||
            result.mimeType !== "application/pdf" ||
            result.sizeBytes <= PDF_STREAM_THRESHOLD_BYTES ||
            result.sizeBytes > PDF_STREAM_MAX_BYTES
          ) {
            setProbe({ mode: "buffered" });
            return;
          }
          const nextMtime = typeof result.modifiedAt === "number" ? result.modifiedAt : null;
          setProbe((prev) => {
            if (prev.mode !== "stream") {
              return { mode: "stream", sizeBytes: result.sizeBytes, modifiedAt: nextMtime, revision: 0 };
            }
            if (prev.sizeBytes !== result.sizeBytes || prev.modifiedAt !== nextMtime) {
              return { mode: "stream", sizeBytes: result.sizeBytes, modifiedAt: nextMtime, revision: prev.revision + 1 };
            }
            return prev;
          });
        },
        () => {
          staleProbeInFlightRef.current = false;
          if (!isCancelled()) setProbe({ mode: "buffered" });
        },
      );
    },
    [canProbeStream, conversationId, props.filePath],
  );

  useEffect(() => {
    if (!canProbeStream) {
      setProbe({ mode: "buffered" });
      return;
    }
    let cancelled = false;
    setProbe({ mode: "pending" });
    staleProbeInFlightRef.current = false;
    runStreamCheck(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [canProbeStream, runStreamCheck]);

  useEffect(() => {
    if (!active || probe.mode !== "stream" || !canProbeStream) return;
    let cancelled = false;
    const elapsed = steadyNow() - checkedAtRef.current;
    const delay = Math.max(0, PDF_STREAM_RECHECK_MS - elapsed);
    if (delay === 0) {
      runStreamCheck(() => cancelled);
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(() => runStreamCheck(() => cancelled), delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, canProbeStream, probe.mode, runStreamCheck]);

  const handleStreamStale = useCallback(() => {
    if (!canProbeStream || staleProbeInFlightRef.current) return;
    staleProbeInFlightRef.current = true;
    runStreamCheck(() => !mountedRef.current);
  }, [canProbeStream, runStreamCheck]);

  if (probe.mode === "stream") {
    return (
      <PdfViewerCardContent
        key={`stream-${probe.revision}`}
        {...props}
        bytes={null}
        streamSizeBytes={probe.sizeBytes}
        streamModifiedAt={probe.modifiedAt}
        onStreamStale={handleStreamStale}
        fileError={null}
        fileMissing={false}
      />
    );
  }
  if (probe.mode === "pending") {
    return (
      <PdfViewerCardContent
        {...props}
        bytes={null}
        streamSizeBytes={0}
        streamModifiedAt={null}
        onStreamStale={undefined}
        fileError={null}
        fileMissing={false}
      />
    );
  }
  return <BufferedPdfViewerCard key={source?.key ?? conversationId} {...props} />;
}

function BufferedPdfViewerCard(props: PdfViewerCardProps & { onRetry: () => void }) {
  const t = useT();
  const { bytes, error: fileError, missing: fileMissing } = useDisplayFileBytes(props.filePath, t("app.chat.pdfViewer.hostRequired"));
  return (
    <PdfViewerCardContent
      // A fast re-read can remove and replace the browser between two frames.
      // Mount a fresh reader (and Rune id), not a new node at the old id and
      // unchanged bounds: Rune won't report another layout to create its WebView.
      key={bytes ? "loaded" : "pending"}
      {...props}
      bytes={bytes}
      streamSizeBytes={0}
      streamModifiedAt={null}
      onStreamStale={undefined}
      fileError={fileError}
      fileMissing={fileMissing}
    />
  );
}

const messageData = (m: WebviewMessage): { type?: unknown; [key: string]: unknown } | null => {
  let data: unknown = m.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" ? (data as { type?: unknown }) : null;
};

function PdfViewerCardContent({
  filePath,
  title,
  pageRail = false,
  onPageChange,
  onRetry,
  bytes,
  streamSizeBytes,
  streamModifiedAt,
  onStreamStale,
  fileError,
  fileMissing,
}: PdfViewerCardProps & {
  onRetry: () => void;
  bytes: Uint8Array | null;
  streamSizeBytes: number;
  streamModifiedAt: number | null;
  onStreamStale?: () => void;
  fileError: string | null;
  fileMissing: boolean;
}) {
  const t = useT();
  const tokens = useTokens();
  const viewerItemId = useContext(ViewerItemContext);
  const viewStateKey = viewerItemId ?? `pdf:${filePath}`;
  const viewId = `pdf-viewer-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const initialPageRef = useRef(Math.max(1, getViewerViewState(viewStateKey)?.pdfPage ?? 1));
  const [loadStatus, setLoadStatus] = useState<LoadStatus>("loading");
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(initialPageRef.current);

  const status: LoadStatus = fileError ? "error" : loadStatus;
  const errorMessage = fileError ?? loadErrorMessage;

  const themeCss = useMemo(() => pdfPageTheme(tokens), [tokens]);
  const labels = useMemo(() => ({ pages: t("shell.display.pdf.pages"), page: t("shell.display.pdf.page") }), [t]);
  const page = useRef({ bytes, streamSizeBytes, streamModifiedAt, onStreamStale, filePath, themeCss, pageRail, labels });
  page.current = { bytes, streamSizeBytes, streamModifiedAt, onStreamStale, filePath, themeCss, pageRail, labels };

  useEffect(() => {
    void stella.engine.webview.post(viewId, { type: "stella:pdf-theme", css: themeCss }).catch(() => {});
  }, [themeCss, viewId]);

  useEffect(() => {
    if (numPages > 0) {
      patchViewerViewState(viewStateKey, { pdfPage: currentPage });
      onPageChange?.(currentPage, numPages);
    }
  }, [currentPage, numPages, onPageChange, viewStateKey]);

  const onRequest = useCallback((r: WebviewRequest) => {
    const respond = (status: number, headers: Record<string, string>, body: string | Uint8Array) => void stella.engine.webview.respond(r.rid, { status, headers, body }).catch(() => {});
    const name = new URL(r.url).pathname.replace(/^\/+/, "");
    if (name === "index.html") {
      return respond(
        200,
        { "content-type": "text/html; charset=utf-8" },
        pdfPageHtml(page.current.themeCss, page.current.pageRail, page.current.labels, page.current.streamSizeBytes, initialPageRef.current),
      );
    }
    if (name === "document.pdf") {
      return page.current.bytes ? respond(200, { "content-type": "application/pdf" }, page.current.bytes) : respond(404, {}, "");
    }
    if (name.startsWith("range/") && page.current.streamSizeBytes > 0) {
      const parts = name.split("/");
      const offset = Number(parts[1]);
      const length = Number(parts[2]);
      if (!Number.isFinite(offset) || !Number.isFinite(length) || offset < 0 || length < 0) {
        return respond(400, {}, "");
      }
      void readLocalPdfRange(page.current.filePath, offset, length, {
        sizeBytes: page.current.streamSizeBytes,
        modifiedAt: page.current.streamModifiedAt,
      }).then(
        (result) => {
          if (result.kind === "ok") {
            return respond(200, { "content-type": "application/octet-stream" }, result.bytes);
          }
          if (result.kind === "stale") {
            respond(409, {}, "");
            page.current.onStreamStale?.();
            return;
          }
          return respond(500, { "content-type": "text/plain; charset=utf-8" }, result.message);
        },
        () => respond(500, {}, ""),
      );
      return;
    }
    const asset = pdfjsAsset(name);
    if (!asset) return respond(404, {}, "");
    void asset.bytes.then(
      (body) => respond(200, { "content-type": asset.contentType }, body),
      () => respond(404, {}, ""),
    );
  }, []);

  const onMessage = useCallback(
    (m: WebviewMessage) => {
      const data = messageData(m);
      if (data?.type === "stella:pdf-loaded" && typeof data.numPages === "number") {
        const clampedTotal = Math.max(data.numPages, 1);
        setNumPages(clampedTotal);
        if (typeof data.page === "number") {
          setCurrentPage(Math.min(clampedTotal, Math.max(1, data.page)));
        }
        setLoadStatus("ready");
      } else if (data?.type === "stella:pdf-page" && typeof data.page === "number") {
        setCurrentPage(data.page);
      } else if (data?.type === "stella:pdf-stale") {
        page.current.onStreamStale?.();
      } else if (data?.type === "stella:pdf-error") {
        setLoadStatus("error");
        setLoadErrorMessage((typeof data.message === "string" && data.message) || t("app.chat.pdfViewer.loadFailed"));
      }
    },
    [t],
  );

  const scrollToPage = useCallback(
    (pageNumber: number) => {
      setCurrentPage(pageNumber);
      patchViewerViewState(viewStateKey, { pdfPage: pageNumber });
      void stella.engine.webview.post(viewId, { type: "stella:pdf-goto", page: pageNumber }).catch(() => {});
    },
    [viewId, viewStateKey],
  );

  useRegisterViewerNav(
    pageRail && numPages > 1
      ? {
          canPrevious: currentPage > 1,
          canNext: currentPage < numPages,
          previous: () => scrollToPage(Math.max(1, currentPage - 1)),
          next: () => scrollToPage(Math.min(numPages, currentPage + 1)),
          previousLabel: t("shell.display.pdf.previousPage"),
          nextLabel: t("shell.display.pdf.nextPage"),
        }
      : null,
  );

  const headerTitle = title?.replace(/\.pdf$/i, "") ?? filePath.split(/[\\/]/).pop()?.replace(/\.pdf$/i, "") ?? "PDF";
  const { actionStatus, handleSave, handleCopy } = useFilePreviewActions({
    sourcePath: filePath,
    suggestedName: filePath.split(/[\\/]/).pop() ?? title ?? "document.pdf",
  });
  const url = useMemo(() => pdfViewerUrl("index.html"), []);
  const readyToRender = Boolean(bytes) || streamSizeBytes > 0;

  return (
    <FilePreviewCardShell
      grow
      headerAlign="center"
      eyebrow="PDF"
      title={headerTitle}
      titlePath={filePath}
      meta={
        status === "ready" && numPages > 0 ? (
          <text shrink={false} {...look(fontSize.sm, 400)} color={tokens.c.mutedForeground} features="'tnum' 1">
            {`${currentPage} / ${numPages}`}
          </text>
        ) : null
      }
      actionStatus={actionStatus}
      hideActions={Boolean(fileError) && fileMissing}
      onSave={handleSave}
      onCopy={handleCopy}
    >
      {status === "error" ? (
        <PreviewProblem error={errorMessage ?? t("app.chat.pdfViewer.loadFailed")} missing={Boolean(fileError) && fileMissing} {...(fileMissing ? {} : { onRetry })} />
      ) : readyToRender ? (
        <webview id={viewId} grow={1} minH={0} w="full" label={headerTitle} url={url} protocols={PROTOCOLS} fill={tokens.c.background} onRequest={onRequest} onMessage={onMessage} />
      ) : (
        <text py={28} px={16} textAlign="center" {...look(fontSize.base, 400)} color={tokens.c.mutedForeground}>
          {t("app.chat.pdfViewer.loading")}
        </text>
      )}
    </FilePreviewCardShell>
  );
}
