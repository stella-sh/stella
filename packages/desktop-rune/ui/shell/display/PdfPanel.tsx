import { watch } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useOptionalUiState } from "@/context/ui-state";
import { getViewerViewState, patchViewerViewState } from "@/features/workspace-display/tab-store";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { engineFeatures } from "@/platform/desktop/native-html";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import { useDisplayFileBytes } from "@/shared/hooks/use-display-file-data";
import { useFilePreviewActions } from "@/features/chat/hooks/use-file-preview-actions";
import { useT } from "@/shared/i18n";
import { useRegisterViewerNav, ViewerItemContext } from "@/shell/workspace-stage/viewer-item-context";
import type { PdfMatches, PdfState } from "../../../host/rune-jsx/props";
import { FilePreviewCardShell } from "../../chat/FilePreviewCardShell";
import { Button, IconButton, Icons, showContextMenu, TextField, useRetainedSurfaceActive } from "../../kit";
import { APP_TRACKING, fixed, fontSize, look, radius, useTokens } from "../../theme";
import { PreviewProblem } from "./preview-states";

type Props = { filePath: string; title?: string; pageRail?: boolean; onPageChange?: (page: number, total: number) => void; onRetry: () => void };

/** On Windows the process that reads a PDF can still read other files and use the network, so PDFs stay in pdf.js there. */
const PDF_READER_CONFINED = process.platform !== "win32";

/** Whether PDFs are drawn by the engine's `<pdf>`; pdf.js shows them otherwise. */
export const nativePdf = (): boolean => PDF_READER_CONFINED && engineFeatures().has("pdf-view");

const RAIL_W = 112;
const THUMB_W = 76;
const FIND_KEYS = ["mod+F"];
const FINDING_KEYS = [...FIND_KEYS, "Escape"];
const LINKS = new Set(["http:", "https:", "mailto:"]);
/** A file being written settles before it is opened again. */
const SETTLE_MS = 200;

/** Reads a byte of the file here first: macOS asks the person about a folder like Downloads for Stella, not for the confined process that reads PDFs. */
async function readHere(path: string): Promise<boolean> {
  const file = await open(path, "r");
  try {
    await file.read(new Uint8Array(1), 0, 1, 0);
  } finally {
    await file.close();
  }
  return true;
}

export function PdfPanel(props: Props) {
  const source = useContext(DisplayFileSourceContext);
  const conversationId = useOptionalUiState()?.state.conversationId ?? null;
  const [local, setLocal] = useState<boolean | null>(source ? false : null);
  useEffect(() => {
    if (source) return;
    let live = true;
    void window.desktop!.display.statPath(props.filePath, { conversationId }).then(
      (r) => Boolean(r && r.kind === "file" && !r.deviceId && !r.deviceName) && readHere(props.filePath),
    ).catch(() => false).then((here) => live && setLocal(here));
    return () => { live = false; };
  }, [conversationId, props.filePath, source]);
  if (local === null) return null;
  return local ? <Panel {...props} url={props.filePath} error={null} missing={false} /> : <Loaded {...props} />;
}

/** A PDF can hold any address: only web and mail links leave it, never one that names a file, a share or another app. */
function openLink(address: string) {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !LINKS.has(url.protocol)) return;
  if (url.protocol === "mailto:") void stella.engine.shell.openExternal(url.href).catch(() => {});
  else openExternalUrl(url.href);
}

/** Calls `onChange` when the file at `path` is written again, or was while its viewer was put away. */
function useFileChanges(path: string | null, onChange: () => void) {
  const active = useRetainedSurfaceActive();
  const seen = useRef<string | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  useEffect(() => {
    if (!path || !active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => void stat(path).then((s) => {
      const now = `${s.size}:${s.mtimeMs}`;
      if (!live || seen.current === now) return;
      const first = seen.current === null;
      seen.current = now;
      if (!first) changed.current();
    }, () => {});
    check();
    let watcher: ReturnType<typeof watch> | null = null;
    try {
      watcher = watch(dirname(path), (_, name) => {
        if (name && name !== basename(path)) return;
        clearTimeout(timer);
        timer = setTimeout(check, SETTLE_MS);
      });
      watcher.on("error", () => watcher?.close());
    } catch {}
    return () => {
      live = false;
      clearTimeout(timer);
      watcher?.close();
    };
  }, [active, path]);
}

/** A file only the UI can read (Drive, another computer): its bytes go to the engine under a name. */
function Loaded(props: Props) {
  const { bytes, error, missing } = useDisplayFileBytes(props.filePath, useT()("app.chat.pdfViewer.hostRequired"));
  const name = `mem:${useId()}`;
  return <Panel {...props} url={name} bytes={bytes} error={error} missing={missing} />;
}

function Panel({ filePath, title, pageRail, onPageChange, onRetry, url, bytes, error, missing }: Props & { url: string; bytes?: Uint8Array | null; error: string | null; missing: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const itemId = useContext(ViewerItemContext);
  const stateKey = itemId ?? `pdf:${filePath}`;
  const id = `pdf-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const first = useRef(Math.max(1, getViewerViewState(stateKey)?.pdfPage ?? 1));
  const [failed, setFailed] = useState<string | null>(null);
  const [locked, setLocked] = useState<{ wrong: boolean } | null>(null);
  const [at, setAt] = useState({ page: first.current, total: 0 });
  const [zoom, setZoom] = useState(1);
  const [wide, setWide] = useState(true);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<PdfMatches | null>(null);
  const pdf = stella.engine.pdf;

  useFileChanges(url === filePath ? filePath : null, () => {
    if (failed) onRetry();
    else void pdf.reload(id).catch(() => {});
  });

  useEffect(() => {
    if (bytes) void pdf.load(id, url, bytes).catch(() => {});
  }, [bytes, id, pdf, url]);

  const onState = useCallback((e: PdfState) => {
    if (e.state === "error") setFailed(t("app.chat.pdfViewer.loadFailed"));
    setLocked(e.state === "password" ? { wrong: Boolean(e.wrong) } : null);
  }, [t]);
  const onPage = useCallback((e: { page: number; total: number }) => {
    setAt(e);
    patchViewerViewState(stateKey, { pdfPage: e.page });
    onPageChange?.(e.page, e.total);
  }, [onPageChange, stateKey]);
  const goTo = useCallback((page: number) => void pdf.goto(id, page).catch(() => {}), [id, pdf]);

  useRegisterViewerNav(
    pageRail && at.total > 1
      ? {
          canPrevious: at.page > 1,
          canNext: at.page < at.total,
          previous: () => goTo(at.page - 1),
          next: () => goTo(at.page + 1),
          previousLabel: t("shell.display.pdf.previousPage"),
          nextLabel: t("shell.display.pdf.nextPage"),
        }
      : null,
  );

  const find = useCallback((text: string) => {
    setQuery(text);
    setMatches(null);
    void pdf.search(id, text).catch(() => {});
  }, [id, pdf]);
  const closeFind = useCallback(() => { setFinding(false); find(""); }, [find]);
  const menu = useCallback((e: { x: number; y: number; text: string | null }) => {
    void showContextMenu([
      { id: "copy", label: t("common.copy"), enabled: Boolean(e.text), run: () => void pdf.copy(id) },
      { id: "find", label: t("shell.display.pdf.find"), run: () => setFinding(true) },
    ], { x: e.x, y: e.y });
  }, [id, pdf, t]);

  const { actionStatus, handleSave, handleCopy } = useFilePreviewActions({ sourcePath: filePath, suggestedName: filePath.split(/[\\/]/).pop() ?? "document.pdf" });
  const name = title?.replace(/\.pdf$/i, "") ?? filePath.split(/[\\/]/).pop()?.replace(/\.pdf$/i, "") ?? "PDF";
  const problem = error ?? failed;
  const small = look(fontSize.sm, 400);
  const pages = useMemo(() => Array.from({ length: at.total }, (_, i) => i + 1), [at.total]);
  const found = !query ? "" : !matches ? "" : matches.total === 0 ? (matches.done ? t("shell.dock.noMatches") : "") : t("shell.display.pdf.matches", { current: (matches.current ?? 0) + 1, total: matches.total });

  return (
    <FilePreviewCardShell
      grow
      headerAlign="center"
      eyebrow="PDF"
      title={name}
      titlePath={filePath}
      meta={
        at.total > 0 ? (
          <row shrink={false} align="center" gap={2}>
            <IconButton icon={Icons.stella.Search} label={t("shell.display.pdf.find")} size="sm" active={finding} onPress={() => (finding ? closeFind() : setFinding(true))} />
            <IconButton icon={Icons.stella.Minus} label={t("shell.display.viewKit.zoomOut")} size="sm" onPress={() => void pdf.zoom(id, "out")} />
            <box role="button" label={t("shell.display.pdf.fitWidth")} focusable w={42} py={4} radius={radius.sm} hoverFill={tokens.c.surfaceInset} onPress={() => void pdf.zoom(id, "width")}>
              <text w="full" textAlign="center" {...small} color={tokens.c.mutedForeground} features="'tnum' 1">{`${Math.round(zoom * 100)}%`}</text>
            </box>
            <IconButton icon={Icons.stella.Plus} label={t("shell.display.viewKit.zoomIn")} size="sm" onPress={() => void pdf.zoom(id, "in")} />
            <text ml={8} shrink={false} {...small} color={tokens.c.mutedForeground} features="'tnum' 1">{`${at.page} / ${at.total}`}</text>
          </row>
        ) : null
      }
      actionStatus={actionStatus}
      hideActions={missing}
      onSave={handleSave}
      onCopy={handleCopy}
    >
      {problem ? (
        <PreviewProblem error={problem} missing={missing} {...(missing ? {} : { onRetry })} />
      ) : (
        <row id={`${id}-body`} grow={1} minH={0} w="full" fill={tokens.c.background} keys={finding ? FINDING_KEYS : FIND_KEYS} onKey={(e: { chord: string }) => (e.chord === "Escape" ? closeFind() : setFinding(true))} onSize={(s: { w: number }) => setWide(s.w > 594)}>
          {pageRail && wide && at.total > 1 ? (
            <col id={`${id}-rail`} w={RAIL_W} h="full" shrink={false} scrollY borderSides={[0, 1, 0, 0]} border={tokens.c.border}>
              <list w="full" estimate={THUMB_W * 1.3 + 32} overscan={[4, 6]} growth={false}>
                {pages.map((n) => (
                  <col key={n} id={`${id}-thumb-${n}`} role="button" focusable label={t("shell.display.pdf.page", { number: n })} w="full" align="center" gap={5} py={6} onPress={() => goTo(n)}>
                    <box radius={radius.xs} clip={radius.xs} fill={fixed.white} border={n === at.page ? tokens.c.interactive : tokens.c.border} borderWidth={n === at.page ? 2 : 1}>
                      <pdfpage url={url} page={n} w={THUMB_W} h={Math.round(THUMB_W * 1.294)} />
                    </box>
                    <text {...look(fontSize.xs, 400)} color={n === at.page ? tokens.c.foreground : tokens.c.mutedForeground} features="'tnum' 1">{String(n)}</text>
                  </col>
                ))}
              </list>
            </col>
          ) : null}
          <box grow={1} minW={0} h="full">
            <pdf
              id={id}
              url={url}
              page={first.current}
              dark={tokens.dark}
              w="full"
              h="full"
              fill={tokens.c.background}
              role="document"
              label={at.total > 0 ? t("shell.display.pdf.reading", { name, page: at.page, total: at.total }) : name}
              placeholder={t("shell.display.pdf.pageFailed")}
              onPdfState={onState}
              onPdfPage={onPage}
              onPdfZoom={(e) => setZoom(e.zoom)}
              onPdfMatches={setMatches}
              onPdfLink={(e) => openLink(e.url)}
              onPdfMenu={menu}
            />
            {locked ? <Locked id={`${id}-password`} wrong={locked.wrong} onOpen={(password) => pdf.unlock(id, password)} /> : null}
            {finding ? (
              <row absolute={{ bottom: 14, right: 14 }} align="center" gap={4} pl={6} pr={4} py={4} radius={radius.lg} fill={tokens.c.background} border={tokens.c.border} shadows={tokens.shadow.md}>
                <TextField id={`${id}-find`} label={t("shell.display.pdf.find")} hideLabel placeholder={t("shell.dock.search")} variant="bare" width={170} autoFocus value={query} onValueChange={find} onSubmit={() => void pdf.next(id)} onEscape={closeFind} />
                <text minW={64} nowrap textAlign="end" {...small} tracking={APP_TRACKING} color={tokens.c.mutedForeground} features="'tnum' 1">{found}</text>
                <IconButton icon={Icons.stella.ChevronLeft} label={t("shell.display.pdf.previousMatch")} size="sm" onPress={() => void pdf.previous(id)} />
                <IconButton icon={Icons.stella.ChevronRight} label={t("shell.display.pdf.nextMatch")} size="sm" onPress={() => void pdf.next(id)} />
              </row>
            ) : null}
          </box>
        </row>
      )}
    </FilePreviewCardShell>
  );
}
function Locked({ id, wrong, onOpen }: { id: string; wrong: boolean; onOpen: (password: string) => Promise<unknown> }) {
  const t = useT();
  const tokens = useTokens();
  const [password, setPassword] = useState("");
  const open = () => {
    if (password) void onOpen(password).catch(() => {});
  };
  return (
    <col absolute={{ top: 0, right: 0, bottom: 0, left: 0 }} align="center" justify="center" gap={14} fill={tokens.c.background}>
      <text {...look(fontSize.md, 600)} color={tokens.c.foreground}>{t("shell.display.pdf.locked")}</text>
      <row align="start" gap={8}>
        <TextField id={id} label={t("shell.display.pdf.password")} hideLabel placeholder={t("shell.display.pdf.password")} secure autoFocus width={220} value={password} error={wrong ? t("shell.display.pdf.wrongPassword") : undefined} onValueChange={setPassword} onSubmit={open} />
        <Button variant="primary" disabled={!password} onPress={open}>{t("common.open")}</Button>
      </row>
    </col>
  );
}
