import { useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { showToast } from "@/kit";
import { useCanvasShare, useDocumentLink, useSharedCanvasLinks, useViewLink, type CanvasLinkVisibility, type SharedCanvasLink } from "@/features/canvas-share/canvas-share-context";
import { useCanvasShareDocument } from "./canvas-share-document";
import { embedCanvasAssetsForShare } from "./use-embedded-canvas-assets";
import type { CanvasHtmlItem } from "@/shell/display/canvas-tab/canvas-items";
import { useT } from "@/shared/i18n";
import { deviceFileMissingMessage } from "@stella/contracts/device-files";
import { SHARE_MAX_HTML_BYTES } from "@stella/contracts/backend/shares";
import { DisplayFileSourceContext, type DisplayFileSource } from "@/shared/hooks/display-file-source";
import { Button, ConfirmDialog, FIELD_RADIUS, Icon, IconButton, Icons, Popover, fieldFocusRing } from "../../../kit";
import { derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../../theme";
import type { ViewerShareTarget } from "../../workspace-stage/viewer-share";

const decoder = new TextDecoder("utf-8");

const readCanvasHtml = async (filePath: string, source: DisplayFileSource | null): Promise<string> => {
  if (source) return decoder.decode((await source.read(filePath)).bytes);
  const readFile = window.desktop?.display?.readFile;
  if (typeof readFile !== "function") throw new Error("Canvas file access requires the Stella desktop app.");
  const result = await readFile(filePath);
  if (result.missing) throw new Error(deviceFileMissingMessage(result.reason, filePath));
  return decoder.decode(result.bytes);
};

class CanvasNotShareableError extends Error {}

const megabytes = (bytes: number): string => {
  const value = bytes / (1024 * 1024);
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} MB`;
};

const readCanvasFile = async (filePath: string, source: DisplayFileSource | null, maxBytes: number) => {
  if (source) return await source.read(filePath, maxBytes);
  const result = await window.desktop?.display?.readFile?.(filePath, { maxBytes });
  return result && !result.missing ? result : null;
};

const fileName = (path: string) => path.split(/[\\/]/u).pop() ?? path;

const readShareableHtml = async (filePath: string, source: DisplayFileSource | null): Promise<string> => {
  const page = await readCanvasHtml(filePath, source);
  const documentPath = source?.driveOwner && source.drivePath ? `/${source.drivePath.replace(/^\/+/u, "")}` : filePath;
  const { html, unread } = await embedCanvasAssetsForShare(page, documentPath, (path, maxBytes) => readCanvasFile(path, source, maxBytes));
  if (unread.length > 0) {
    const names = unread.slice(0, 3).map(fileName).join(", ") + (unread.length > 3 ? ` and ${unread.length - 3} more` : "");
    throw new CanvasNotShareableError(`This page uses ${names}, which couldn't be included, so it would be broken for anyone who opens the link.`);
  }
  const bytes = new TextEncoder().encode(html).byteLength;
  if (bytes > SHARE_MAX_HTML_BYTES) throw new CanvasNotShareableError(`This canvas is ${megabytes(bytes)} with the files it uses; a public link can hold up to ${megabytes(SHARE_MAX_HTML_BYTES)}.`);
  return html;
};

const publishFailureReason = (error: unknown): string | null => {
  if (error instanceof CanvasNotShareableError) return error.message;
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  return (code === "BAD_REQUEST" || code === "NOT_FOUND") && error instanceof Error ? error.message : null;
};

const drivePathOf = (item: CanvasHtmlItem, source: DisplayFileSource | null): string | null => {
  if (source?.driveOwner || item.driveOwner) return null;
  const path = item.cloudDrivePath ?? source?.drivePath ?? (item.driveBacked ? item.filePath.replace(/^\/+/u, "") : null);
  return path && /\.html?$/iu.test(path) ? path : null;
};

const openInSystemBrowser = (url: string): void => {
  window.desktop?.system.openExternal?.(url);
};

const formatDate = (ms: number): string => {
  try {
    return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
};

const isPublicLink = (link: SharedCanvasLink): boolean => link.visibility !== "private";

const shareLook = (t: Tokens) =>
  derive(t, "canvas-share", (t) => ({
    fieldBorder: mixOklch(t.c.foreground, 14, "transparent"),
    fieldFill: mixOklch(t.c.foreground, 5, "transparent"),
    rowHover: mixOklch(t.c.foreground, 5, "transparent"),
    error: mixOklch(t.c.destructive, 72, t.c.textBase),
  }));

const TEXT = look(fontSize.sm, 400);
const TEXT_POPOVER = look(fontSize.sm, 400, { lh: 1.5 });
const TEXT_MEDIUM = look(fontSize.sm, 500, { lh: 1.5 });
const META = look(fontSize.xs, 400, { lh: 1.5 });

const useCopyLink = () => {
  const t = useT();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback(
    async (url: string) => {
      if (await copyTextToClipboard(url)) {
        setCopied(url);
        showToast(t("shell.display.canvasShare.toasts.linkCopied"));
        window.setTimeout(() => setCopied(null), 1600);
      } else {
        showToast(t("shell.display.canvasShare.toasts.copyFailed"));
      }
    },
    [t],
  );
  return { copied, copy };
};

function State({ error = false, children }: { error?: boolean; children: ReactNode }) {
  const t = useTokens();
  const l = shareLook(t);
  return (
    <row align="center" gap={8} py={4} px={2}>
      {error ? null : <Icon icon={Icons.stella.LoaderCircle} size={15} strokeWidth={2} color={t.c.textMuted} spin={0.8} />}
      <text {...TEXT_POPOVER} color={error ? l.error : t.c.textWeak}>
        {children}
      </text>
    </row>
  );
}

type Pending = CanvasLinkVisibility | "open" | null;

function CanvasLinkPanel({ item }: { item: CanvasHtmlItem }) {
  const t = useT();
  const tk = useTokens();
  const share = useCanvasShare();
  const fileSource = useContext(DisplayFileSourceContext);
  const document = useCanvasShareDocument(item, fileSource);
  const linkView = useDocumentLink(share ? document : null);
  const link = linkView.value;
  const [pending, setPending] = useState<Pending>(null);
  const [failed, setFailed] = useState<{ reason: string | null } | null>(null);
  const drivePath = drivePathOf(item, fileSource);
  const { copied, copy } = useCopyLink();

  const setVisibility = useCallback(
    async (visibility: CanvasLinkVisibility) => {
      if (!share || !document) return;
      setPending(visibility);
      setFailed(null);
      try {
        if (link) {
          await share.setVisibility({ slug: link.slug, visibility, document });
        } else if (drivePath) {
          await share.saveDriveDocument({ document, path: drivePath, title: item.title, visibility });
        } else {
          await share.save({ document, html: await readShareableHtml(item.filePath, fileSource), title: item.title, visibility });
        }
        showToast(t(visibility === "public" ? "shell.display.canvasShare.toasts.madePublic" : "shell.display.canvasShare.toasts.madePrivate"));
      } catch (error) {
        setFailed({ reason: publishFailureReason(error) });
        showToast(t("shell.display.canvasShare.toasts.visibilityFailed"));
      } finally {
        setPending(null);
      }
    },
    [share, link, document, drivePath, fileSource, item.filePath, item.title, t],
  );

  const onOpen = useCallback(async () => {
    if (!share || !link) return;
    setPending("open");
    try {
      openInSystemBrowser(await share.viewLink({ slug: link.slug }));
    } catch {
      showToast(t("shell.display.canvasShare.toasts.openFailed"));
    } finally {
      setPending(null);
    }
  }, [share, link, t]);

  if (document === undefined || (document && link === undefined && linkView.status !== "error")) return <State>{t("common.loading")}</State>;
  if (document === null) return <State error>{t("shell.display.canvasShare.publishFailed")}</State>;

  if (!link) {
    return (
      <col gap={10}>
        <text {...TEXT} color={tk.c.textWeak}>
          {t("shell.display.canvasShare.noLink")}
        </text>
        {failed ? <State error>{failed.reason ?? t("shell.display.canvasShare.publishFailed")}</State> : null}
        <row wrap align="center" gap={6}>
          <Button id="canvas-share-make-public" variant="primary" icon={Icons.stella.Globe} disabled={pending !== null} busy={pending === "public"} onPress={() => void setVisibility("public")}>
            {t("shell.display.canvasShare.makePublic")}
          </Button>
        </row>
      </col>
    );
  }

  return <LinkDetails link={link} pending={pending} copied={copied} copy={copy} setVisibility={setVisibility} onOpen={onOpen} liveLabel={t("shell.display.canvasShare.live")} publicLinkLabel={t("shell.display.canvasShare.publicLink")} />;
}

function LinkDetails({
  link,
  pending,
  copied,
  copy,
  setVisibility,
  onOpen,
  liveLabel,
  publicLinkLabel,
}: {
  liveLabel: string;
  publicLinkLabel: string;
  link: SharedCanvasLink;
  pending: Pending;
  copied: string | null;
  copy: (url: string) => Promise<void>;
  setVisibility: (visibility: CanvasLinkVisibility) => Promise<void>;
  onOpen: () => Promise<void>;
}) {
  const t = useT();
  const tk = useTokens();
  const l = shareLook(tk);
  const isPublic = isPublicLink(link);
  const linkLabel = isPublic ? publicLinkLabel : t("shell.display.canvasShare.privateLink");
  return (
    <col gap={10}>
      <row align="center" gap={6}>
        <Icon icon={isPublic ? Icons.stella.Globe : Icons.stella.Lock} size={14} strokeWidth={1.6} color={tk.c.textStrong} />
        <text {...TEXT_MEDIUM} color={tk.c.textStrong}>
          {isPublic ? liveLabel : t("shell.display.canvasShare.privateLink")}
        </text>
      </row>
      <text {...TEXT} color={tk.c.textWeak}>
        {t(isPublic ? "shell.display.canvasShare.publicHint" : "shell.display.canvasShare.privateHint")}
      </text>
      <row align="center" gap={6}>
        <input id="canvas-share-url" grow={1} minW={0} h={30} px={11} radius={FIELD_RADIUS} border={l.fieldBorder} focusBorder={tk.c.interactive} fill={l.fieldFill} {...TEXT} color={tk.c.textBase} value={link.url} readOnly selectOnFocus spellcheck={false} label={linkLabel} focusRing={{ ...fieldFocusRing(tk), radius: FIELD_RADIUS }} />
        <IconButton id="canvas-share-copy" icon={copied === link.url ? Icons.stella.Check : Icons.stella.Copy} label={t("shell.display.canvasShare.copyLink")} size="md" onPress={() => void copy(link.url)} />
      </row>
      <row wrap align="center" gap={6}>
        <Button id="canvas-share-visibility" variant="primary" icon={isPublic ? Icons.stella.Lock : Icons.stella.Globe} disabled={pending !== null} busy={pending === "public" || pending === "private"} onPress={() => void setVisibility(isPublic ? "private" : "public")}>
          {t(isPublic ? "shell.display.canvasShare.makePrivate" : "shell.display.canvasShare.makePublic")}
        </Button>
        <Button id="canvas-share-open" variant="secondary" icon={Icons.stella.ExternalLink} disabled={pending !== null} busy={pending === "open"} onPress={() => void onOpen()}>
          {t("shell.display.canvasShare.openInBrowser")}
        </Button>
      </row>
      {link.expiresAt ? (
        <text {...META} color={tk.c.textWeak}>
          {t("shell.display.canvasShare.expires", { date: formatDate(link.expiresAt) })}
        </text>
      ) : null}
    </col>
  );
}

function SharedLinksPanel() {
  const t = useT();
  const tk = useTokens();
  const l = shareLook(tk);
  const share = useCanvasShare();
  const live = useSharedCanvasLinks();
  const links = live.value ? live.value.filter(isPublicLink) : null;
  const error = live.status === "error" && links === null;
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<SharedCanvasLink | null>(null);
  const { copied, copy } = useCopyLink();

  const onTakeDown = useCallback(
    async (link: SharedCanvasLink) => {
      if (!share) return;
      setBusy(link.slug);
      try {
        if (link.view || link.document) {
          await share.setVisibility({ slug: link.slug, visibility: "private", ...(link.document ? { document: link.document } : {}) });
          showToast(t("shell.display.canvasShare.toasts.madePrivate"));
        } else {
          await share.revoke({ slug: link.slug });
          showToast(t("shell.display.canvasShare.toasts.revoked"));
        }
      } catch {
        showToast(t(link.view || link.document ? "shell.display.canvasShare.toasts.visibilityFailed" : "shell.display.canvasShare.toasts.revokeFailed"));
      } finally {
        setBusy(null);
      }
    },
    [share, t],
  );

  return (
    <col gap={8}>
      <text {...TEXT_MEDIUM} color={tk.c.textStrong}>
        {t("shell.display.canvasShare.sharedLinks")}
      </text>
      {error ? (
        <State error>{t("shell.display.canvasShare.loadFailed")}</State>
      ) : links === null ? (
        <State>{t("common.loading")}</State>
      ) : links.length === 0 ? (
        <text {...TEXT} color={tk.c.textWeak} py={6} px={2}>
          {t("shell.display.canvasShare.empty")}
        </text>
      ) : (
        <col role="list" gap={4} maxH={320} scrollY>
          {links.map((link) => {
            const keeps = Boolean(link.view || link.document);
            const takeDown = t(keeps ? "shell.display.canvasShare.makePrivate" : "shell.display.canvasShare.revoke");
            return (
              <row key={link.slug} role="listitem" align="center" gap={8} pad={8} radius={radius.md} hover={l.rowHover}>
                <col grow={1} minW={0} gap={2}>
                  <text {...TEXT_MEDIUM} color={tk.c.textStrong} nowrap truncate>
                    {link.title?.trim() || t("shell.display.canvasShare.untitled")}
                  </text>
                  <text {...TEXT_POPOVER} color={tk.c.textWeak} nowrap truncate>
                    {link.url}
                  </text>
                  <text {...META} color={tk.c.textWeak}>
                    {link.expiresAt
                      ? t("shell.display.canvasShare.sharedWithExpiry", { shared: formatDate(link.createdAt), expires: formatDate(link.expiresAt) })
                      : t("shell.display.canvasShare.shared", { date: formatDate(link.createdAt) })}
                  </text>
                </col>
                <row shrink={false} align="center" gap={4}>
                  <IconButton id={`canvas-share-copy-${link.slug}`} icon={copied === link.url ? Icons.stella.Check : Icons.stella.Copy} label={t("shell.display.canvasShare.copyLink")} size="sm" onPress={() => void copy(link.url)} />
                  <IconButton id={`canvas-share-take-down-${link.slug}`} icon={keeps ? Icons.stella.Lock : Icons.stella.Trash2} label={takeDown} size="sm" disabled={busy === link.slug} busy={busy === link.slug} onPress={() => (keeps ? void onTakeDown(link) : setRevoking(link))} />
                </row>
              </row>
            );
          })}
        </col>
      )}
      <ConfirmDialog
        id="canvas-share-revoke-confirm"
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title={t("shell.display.canvasShare.revokeConfirmTitle")}
        body={t("shell.display.canvasShare.revokeConfirmBody")}
        confirmLabel={t("shell.display.canvasShare.revoke")}
        onConfirm={() => (revoking ? onTakeDown(revoking) : undefined)}
      />
    </col>
  );
}

export const CanvasShareBar = ({ item }: { item: CanvasHtmlItem }) => {
  const t = useT();
  const share = useCanvasShare();
  const fileSource = useContext(DisplayFileSourceContext);
  const document = useCanvasShareDocument(item, fileSource);
  const link = useDocumentLink(share ? document : null).value;
  const [shareOpen, setShareOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);

  if (!share) return null;
  const isPublic = link ? isPublicLink(link) : false;
  const key = item.id.replace(/[^\w-]/gu, "_");

  return (
    <row id={`canvas-share-${key}`} absolute={{ top: 10, right: 12 }} raise={3} align="center" gap={6} noWindowDrag>
      <Popover
        id={`canvas-share-link-${key}`}
        open={shareOpen}
        onOpenChange={setShareOpen}
        side="bottom"
        align="end"
        sideOffset={8}
        width={320}
        trigger={({ id, open, toggle }) => <Button id={id} variant="secondary" icon={Icons.stella.Globe} expanded={open} noWindowDrag onPress={toggle}>
          {t(isPublic ? "shell.display.canvasShare.public" : "shell.display.canvasShare.share")}
        </Button>}
      >
        {shareOpen ? <CanvasLinkPanel item={item} /> : null}
      </Popover>
      <Popover
        id={`canvas-share-links-${key}`}
        open={linksOpen}
        onOpenChange={setLinksOpen}
        side="bottom"
        align="end"
        sideOffset={8}
        width={360}
        trigger={({ id, open, toggle }) => <IconButton id={id} variant="glass" icon={Icons.stella.Link} label={t("shell.display.canvasShare.sharedLinks")} active={open} expanded={open} noWindowDrag onPress={toggle} />}
      >
        {linksOpen ? <SharedLinksPanel /> : null}
      </Popover>
    </row>
  );
};

export function useViewId(filePath: string): string | null {
  const read = useCallback(() => globalThis.stella.views?.syncState(filePath)?.viewId ?? null, [filePath]);
  const [viewId, setViewId] = useState<string | null>(read);
  useEffect(() => {
    setViewId(read());
    if (read()) return;
    const timer = setInterval(() => {
      const next = read();
      if (!next) return;
      setViewId(next);
      clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [read]);
  return viewId;
}

function ViewLinkPanel({ viewId }: { viewId: string | null }) {
  const t = useT();
  const tk = useTokens();
  const share = useCanvasShare();
  const linkView = useViewLink(share ? viewId : null);
  const link = linkView.value;
  const [pending, setPending] = useState<Pending>(null);
  const [failed, setFailed] = useState<{ reason: string | null } | null>(null);
  const { copied, copy } = useCopyLink();

  const setVisibility = useCallback(
    async (visibility: CanvasLinkVisibility) => {
      if (!share || !viewId) return;
      setPending(visibility);
      setFailed(null);
      try {
        if (link) await share.setVisibility({ slug: link.slug, visibility });
        else await share.saveView({ viewId, visibility });
        showToast(t(visibility === "public" ? "shell.display.canvasShare.toasts.madePublic" : "shell.display.canvasShare.toasts.madePrivate"));
      } catch (error) {
        setFailed({ reason: publishFailureReason(error) });
        showToast(t("shell.display.canvasShare.toasts.visibilityFailed"));
      } finally {
        setPending(null);
      }
    },
    [share, link, viewId, t],
  );

  const onOpen = useCallback(async () => {
    if (!share || !link) return;
    setPending("open");
    try {
      const url = await share.viewLink({ slug: link.slug });
      if (window.desktop?.system.openExternal) openInSystemBrowser(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      showToast(t("shell.display.canvasShare.toasts.openFailed"));
    } finally {
      setPending(null);
    }
  }, [share, link, t]);

  if (!viewId) return <State error>{t("shell.display.viewShare.notSynced")}</State>;
  if (link === undefined && linkView.status !== "error") return <State>{t("common.loading")}</State>;
  if (!link) {
    return (
      <col gap={10}>
        <text {...TEXT} color={tk.c.textWeak}>
          {t("shell.display.viewShare.noLink")}
        </text>
        {failed ? <State error>{failed.reason ?? t("shell.display.canvasShare.publishFailed")}</State> : null}
        <row wrap align="center" gap={6}>
          <Button id="view-share-make-public" variant="primary" icon={Icons.stella.Globe} disabled={pending !== null} busy={pending === "public"} onPress={() => void setVisibility("public")}>
            {t("shell.display.canvasShare.makePublic")}
          </Button>
          <Button id="view-share-make-private" variant="secondary" icon={Icons.stella.Lock} disabled={pending !== null} busy={pending === "private"} onPress={() => void setVisibility("private")}>
            {t("shell.display.viewShare.makePrivateLink")}
          </Button>
        </row>
      </col>
    );
  }
  return <LinkDetails link={link} pending={pending} copied={copied} copy={copy} setVisibility={setVisibility} onOpen={onOpen} liveLabel={t("shell.display.viewShare.live")} publicLinkLabel={t("shell.display.viewShare.publicLink")} />;
}

export const ViewShareBar = ({ filePath }: { filePath: string }) => {
  const t = useT();
  const share = useCanvasShare();
  const viewId = useViewId(filePath);
  const link = useViewLink(share ? viewId : null).value;
  const [shareOpen, setShareOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);

  if (!share) return null;
  const isPublic = link ? isPublicLink(link) : false;
  const key = filePath.replace(/[^\w-]/gu, "_").slice(-60);

  return (
    <row id={`view-share-${key}`} align="center" gap={6} noWindowDrag>
      <Popover
        id={`view-share-link-${key}`}
        open={shareOpen}
        onOpenChange={setShareOpen}
        side="bottom"
        align="end"
        sideOffset={8}
        width={320}
        trigger={({ id, open, toggle }) => <Button id={id} variant="secondary" icon={Icons.stella.Globe} expanded={open} noWindowDrag onPress={toggle}>
          {t(isPublic ? "shell.display.canvasShare.public" : "shell.display.canvasShare.share")}
        </Button>}
      >
        {shareOpen ? <ViewLinkPanel viewId={viewId} /> : null}
      </Popover>
      <Popover
        id={`view-share-links-${key}`}
        open={linksOpen}
        onOpenChange={setLinksOpen}
        side="bottom"
        align="end"
        sideOffset={8}
        width={360}
        trigger={({ id, open, toggle }) => <IconButton id={id} variant="glass" icon={Icons.stella.Link} label={t("shell.display.canvasShare.sharedLinks")} active={open} expanded={open} noWindowDrag onPress={toggle} />}
      >
        {linksOpen ? <SharedLinksPanel /> : null}
      </Popover>
    </row>
  );
};

export type ShareTriggerProps = { id: string; open: boolean; toggle: () => void; label: string };

type SharePopoverProps = { id: string; open: boolean; onOpenChange: (open: boolean) => void; renderTrigger: (p: ShareTriggerProps) => ReactNode };

export function ShareTargetPopover({ target, ...props }: SharePopoverProps & { target: ViewerShareTarget }) {
  return target.kind === "canvas" ? <CanvasSharePopover {...props} item={target.item} source={target.source} /> : <ViewSharePopover {...props} filePath={target.filePath} />;
}

function SharePopover({ id, open, onOpenChange, renderTrigger, isPublic, children }: SharePopoverProps & { isPublic: boolean; children: ReactNode }) {
  const t = useT();
  const label = t(isPublic ? "shell.display.canvasShare.public" : "shell.display.canvasShare.share");
  return (
    <Popover id={id} open={open} onOpenChange={onOpenChange} side="bottom" align="end" sideOffset={6} width={320} trigger={(p) => renderTrigger({ ...p, label })}>
      {open ? children : null}
    </Popover>
  );
}

function CanvasSharePopover({ item, source, ...props }: SharePopoverProps & { item: CanvasHtmlItem; source: DisplayFileSource | null }) {
  const share = useCanvasShare();
  const document = useCanvasShareDocument(item, source);
  const link = useDocumentLink(share ? document : null).value;
  if (!share) return null;
  return (
    <SharePopover {...props} isPublic={link ? isPublicLink(link) : false}>
      <DisplayFileSourceContext.Provider value={source}>
        <CanvasLinkPanel item={item} />
      </DisplayFileSourceContext.Provider>
    </SharePopover>
  );
}

function ViewSharePopover({ filePath, ...props }: SharePopoverProps & { filePath: string }) {
  const share = useCanvasShare();
  const viewId = useViewId(filePath);
  const link = useViewLink(share ? viewId : null).value;
  if (!share) return null;
  return (
    <SharePopover {...props} isPublic={link ? isPublicLink(link) : false}>
      <ViewLinkPanel viewId={viewId} />
    </SharePopover>
  );
}

export function SharedLinksPopover({ id, open, onOpenChange, renderTrigger }: { id: string; open: boolean; onOpenChange: (open: boolean) => void; renderTrigger: (p: { id: string }) => ReactNode }) {
  return (
    <Popover id={id} open={open} onOpenChange={onOpenChange} side="bottom" align="end" sideOffset={6} width={360} trigger={({ id }) => renderTrigger({ id })}>
      {open ? <SharedLinksPanel /> : null}
    </Popover>
  );
}
