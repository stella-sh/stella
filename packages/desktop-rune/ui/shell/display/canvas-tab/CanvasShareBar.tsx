import { useCallback, useContext, useEffect, useLayoutEffect, useState, type MutableRefObject, type ReactNode } from "react";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { showToast } from "@/kit";
import { useCanvasShare, useDocumentLink, useSharedCanvasLinks, useViewLink, type SharedCanvasLink } from "@/features/canvas-share/canvas-share-context";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { backendClient } from "@/platform/backend/backend-client";
import { forgetSharedCopy, rememberedSharedCopy, shareDriveFile, shareLocalFile, sharePeerDriveFile, type SharedFile } from "@/features/cloud/file-share-link";
import { useCanvasShareDocument } from "./canvas-share-document";
import { embedCanvasAssetsForShare } from "./use-embedded-canvas-assets";
import type { CanvasHtmlItem } from "@/shell/display/canvas-tab/canvas-items";
import { translateNow, useT } from "@/shared/i18n";
import { deviceFileMissingText } from "@stella/contracts/device-files";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { SHARE_MAX_HTML_BYTES } from "@stella/contracts/backend/shares";
import { DisplayFileSourceContext, type DisplayFileSource } from "@/shared/hooks/display-file-source";
import { Button, ConfirmDialog, DropdownMenu, focusRingFor, Icon, IconButton, Icons, MenuItem, MenuSeparator, Popover, withStroke, type IconButtonVariant } from "../../../kit";
import { derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../../theme";
import { useTogetherStatus } from "../../../views/OwnerTogetherBar";
import { COPIED_MS, CopyLinkLabel, ShareChoice } from "./ShareChoice";
import type { ViewerShareTarget } from "../../workspace-stage/viewer-share";

const decoder = new TextDecoder("utf-8");

const readCanvasHtml = async (filePath: string, source: DisplayFileSource | null): Promise<string> => {
  if (source) return decoder.decode((await source.read(filePath)).bytes);
  const readFile = window.desktop?.display?.readFile;
  if (typeof readFile !== "function") throw new Error("Canvas file access requires the Stella desktop app.");
  const result = await readFile(filePath);
  if (result.missing) throw new Error(deviceFileMissingText(result.reason, filePath, translateNow));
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
    const listed = unread.slice(0, 3).map(fileName).join(", ");
    const names = unread.length > 3 ? translateNow("shell.display.canvasShare.namesAndMore", { names: listed, count: unread.length - 3 }) : listed;
    throw new CanvasNotShareableError(translateNow("shell.display.canvasShare.missingAssets", { names }));
  }
  const bytes = new TextEncoder().encode(html).byteLength;
  if (bytes > SHARE_MAX_HTML_BYTES) throw new CanvasNotShareableError(translateNow("shell.display.canvasShare.tooLarge", { size: megabytes(bytes), max: megabytes(SHARE_MAX_HTML_BYTES) }));
  return html;
};

/** What a failed share can tell the user: a page that can't be published says why; everything else gets the generic line. */
const shareFailureReason = (error: unknown): string | null => {
  if (error instanceof CanvasNotShareableError || error instanceof ShareUnavailableError) return error.message;
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  return (code === "BAD_REQUEST" || code === "NOT_FOUND") && error instanceof Error ? error.message : null;
};

class ShareUnavailableError extends Error {}

const drivePathOf = (item: CanvasHtmlItem, source: DisplayFileSource | null): string | null => {
  if (source?.driveOwner || item.driveOwner) return null;
  const path = item.cloudDrivePath ?? source?.drivePath ?? (item.driveBacked ? item.filePath.replace(/^\/+/u, "") : null);
  return path && /\.html?$/iu.test(path) ? path : null;
};

const openInBrowser = (url: string): void => {
  const open = window.desktop?.system.openExternal;
  if (open) open(url);
  else window.open(url, "_blank", "noopener,noreferrer");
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
    rowHover: mixOklch(t.c.foreground, 5, "transparent"),
    error: mixOklch(t.c.destructive, 72, t.c.textBase),
  }));

const TEXT = look(fontSize.sm, 400);
const TEXT_POPOVER = look(fontSize.sm, 400, { lh: 1.5 });
const TEXT_MEDIUM = look(fontSize.sm, 500, { lh: 1.5 });
const META = look(fontSize.xs, 400, { lh: 1.5 });
const ACTION = look(fontSize.sm, 600, { lh: 1.4 });

const useCopyLink = () => {
  const t = useT();
  const [copied, setCopied] = useState<{ url: string } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = useCallback(
    async (url: string) => {
      if (await copyTextToClipboard(url)) setCopied({ url });
      else showToast(t("shell.display.canvasShare.toasts.copyFailed"));
    },
    [t],
  );
  return { copied: copied?.url ?? null, copy };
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

// ─── The Share menu ─────────────────────────────────────────────────────────
// One Share button for every page, view and file. Not shared: the menu offers
// "Copy public link", which makes the link public and copies it in one step.
// Shared: Copy link, Open in browser, and Stop sharing.

export type FileShareTarget = { kind: "file"; drivePath: string | null; driveOwner: string | null; filePath: string | null };
export type ShareTarget = ViewerShareTarget | FileShareTarget;

export type ShareControl = {
  status: "loading" | "private" | "public";
  busy: boolean;
  copyPublicLink: () => void;
  copyLink: () => void;
  /** Copies the link, making it first if there is none. `confirm` shows "Link copied" where it was pressed, or returns false for a toast. */
  share: (confirm: () => boolean) => void;
  openInBrowser: () => void;
  stopSharing: () => void;
  /** Set for an App that can also be used together. */
  together?: ShareControl;
};

type LiveLink = { slug: string; url: string; public: boolean };

/**
 * The shared actions over one item's link. `link` is the backend's live answer (undefined while it
 * loads); a change made here shows at once and gives way when the live answer agrees.
 */
const useShareControl = (link: LiveLink | null | undefined, publish: () => Promise<{ url: string; slug: string }>, unpublish: (slug: string) => Promise<void>): ShareControl => {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<LiveLink | null | undefined>(undefined);
  const liveKey = link === undefined ? undefined : link ? `${link.slug}:${link.public}` : "none";
  useEffect(() => {
    if (local === undefined || liveKey === undefined) return;
    if (Boolean(local?.public) === Boolean(link?.public)) setLocal(undefined);
  }, [liveKey, local, link?.public]);
  const current = local !== undefined ? local : link;
  const status: ShareControl["status"] = current === undefined ? "loading" : current?.public ? "public" : "private";

  const make = useCallback((confirm: () => boolean) => {
    if (busy) return;
    setBusy(true);
    const made = publish();
    const copied = copyTextToClipboard(made.then((shared) => shared.url));
    void (async () => {
      try {
        const shared = await made;
        setLocal({ ...shared, public: true });
        if (!(await copied)) showToast(t("shell.display.canvasShare.toasts.sharedCopyFailed"));
        else if (!confirm()) showToast(t("shell.display.canvasShare.toasts.linkCopied"));
      } catch (error) {
        const reason = shareFailureReason(error);
        showToast(reason ? { title: t("shell.display.canvasShare.toasts.shareFailed"), description: reason } : t("shell.display.canvasShare.toasts.shareFailed"));
      } finally {
        setBusy(false);
      }
    })();
  }, [busy, publish, t]);

  const copy = useCallback((confirm: () => boolean) => {
    const url = current?.url;
    if (!url) return;
    void copyTextToClipboard(url).then((ok) => {
      if (!ok) showToast(t("shell.display.canvasShare.toasts.copyFailed"));
      else if (!confirm()) showToast(t("shell.display.canvasShare.toasts.linkCopied"));
    });
  }, [current?.url, t]);
  const copyPublicLink = useCallback(() => make(() => false), [make]);
  const copyLink = useCallback(() => copy(() => false), [copy]);

  const open = useCallback(() => {
    if (current?.url) openInBrowser(current.url);
  }, [current?.url]);

  const stopSharing = useCallback(() => {
    const slug = current?.slug;
    if (busy || !slug) return;
    setBusy(true);
    void (async () => {
      try {
        await unpublish(slug);
        setLocal(null);
        showToast(t("shell.display.canvasShare.toasts.stoppedSharing"));
      } catch {
        showToast(t("shell.display.canvasShare.toasts.stopFailed"));
      } finally {
        setBusy(false);
      }
    })();
  }, [busy, current?.slug, unpublish, t]);

  return { status, busy, copyPublicLink, copyLink, share: status === "public" ? copy : make, openInBrowser: open, stopSharing };
};

const liveLink = (link: SharedCanvasLink | null | undefined): LiveLink | null | undefined => (link ? { slug: link.slug, url: link.url, public: isPublicLink(link) } : link);

function useCanvasShareControl(item: CanvasHtmlItem, source: DisplayFileSource | null): ShareControl {
  const t = useT();
  const share = useCanvasShare();
  const document = useCanvasShareDocument(item, source);
  const linkView = useDocumentLink(share ? document : null);
  const link = document === undefined ? undefined : document === null ? null : linkView.value === undefined && linkView.status === "error" ? null : linkView.value;
  const drivePath = drivePathOf(item, source);
  const publish = useCallback(async () => {
    if (!share || !document) throw new ShareUnavailableError(t("shell.display.canvasShare.publishFailed"));
    if (link) return await share.setVisibility({ slug: link.slug, visibility: "public", document });
    if (drivePath) return await share.saveDriveDocument({ document, path: drivePath, title: item.title, visibility: "public" });
    return await share.save({ document, html: await readShareableHtml(item.filePath, source), title: item.title, visibility: "public" });
  }, [share, document, link, drivePath, item.filePath, item.title, source, t]);
  const unpublish = useCallback(
    async (slug: string) => {
      if (!share) return;
      await share.setVisibility({ slug, visibility: "private", ...(document ? { document } : {}) });
    },
    [share, document],
  );
  return useShareControl(liveLink(link), publish, unpublish);
}

function useViewShareControl(filePath: string): ShareControl {
  const t = useT();
  const share = useCanvasShare();
  const viewId = useViewId(filePath);
  const linkView = useViewLink(share ? viewId : null);
  const link = !viewId ? null : linkView.value === undefined && linkView.status === "error" ? null : linkView.value;
  const publish = useCallback(async () => {
    if (!share || !viewId) throw new ShareUnavailableError(t("shell.display.viewShare.notSynced"));
    if (link) return await share.setVisibility({ slug: link.slug, visibility: "public" });
    return await share.saveView({ viewId, visibility: "public" });
  }, [share, viewId, link, t]);
  const unpublish = useCallback(
    async (slug: string) => {
      if (share) await share.setVisibility({ slug, visibility: "private" });
    },
    [share],
  );
  return useShareControl(liveLink(link), publish, unpublish);
}

const normalDrivePath = (path: string): string =>
  path
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0)
    .join("/");

/** A file's link lives on the Drive file it was published from: the file itself, or the copy uploaded when it was shared from this computer or a paired one. */
const copyKeyOf = (target: FileShareTarget): string | null => {
  if (target.driveOwner && target.drivePath) return `peer:${target.driveOwner}:${normalDrivePath(target.drivePath)}`;
  if (target.drivePath) return null;
  if (target.filePath && !driveLinkPath(target.filePath)) return `local:${target.filePath}`;
  return null;
};

const directDrivePath = (target: FileShareTarget): string | null => {
  if (target.driveOwner) return null;
  const path = target.drivePath ?? (target.filePath ? driveLinkPath(target.filePath) : null);
  return path ? normalDrivePath(path) : null;
};

function useFileShareControl(target: FileShareTarget): ShareControl {
  const copyKey = copyKeyOf(target);
  const direct = directDrivePath(target);
  const [copyPath, setCopyPath] = useState<string | null>(() => (copyKey ? rememberedSharedCopy(copyKey) : null));
  useEffect(() => setCopyPath(copyKey ? rememberedSharedCopy(copyKey) : null), [copyKey]);
  const publishedFrom = direct ?? copyPath;
  const links = useBackendView("shares.list", publishedFrom ? {} : "skip");
  const found = publishedFrom ? links.value?.find((link) => link.file && normalDrivePath(link.file) === publishedFrom) : null;
  const link = !publishedFrom ? null : links.value === undefined ? (links.status === "error" ? null : undefined) : (found ?? null);

  const { drivePath, driveOwner, filePath } = target;
  const publish = useCallback(async (): Promise<SharedFile> => {
    const shared = driveOwner && drivePath ? await sharePeerDriveFile(drivePath, driveOwner) : drivePath ? await shareDriveFile(drivePath) : filePath ? await shareLocalFile(filePath) : null;
    if (!shared) throw new Error("Nothing to share.");
    if (copyKey) setCopyPath(normalDrivePath(shared.path));
    return shared;
  }, [drivePath, driveOwner, filePath, copyKey]);
  const unpublish = useCallback(
    async (slug: string) => {
      await backendClient.call("shares.revoke", { slug });
      if (copyKey) {
        forgetSharedCopy(copyKey);
        setCopyPath(null);
      }
    },
    [copyKey],
  );
  return useShareControl(liveLink(link), publish, unpublish);
}

type ShareMenuProps = {
  /** Opened by an item in the viewer's title menu rather than a button of its own. */
  anchor?: { id: string; open: boolean; setOpen: (open: boolean) => void };
  id: string;
  variant?: IconButtonVariant;
  /** Adds "All shared links" under the item's own actions, for places with no other menu to hold it. */
  onAllLinks?: () => void;
  /** The same for an App alone, whose Share menu has no "Stop sharing" of its own. */
  onAppLinks?: () => void;
  /** Lets the owner build right-click entries from the same state. */
  controlRef?: MutableRefObject<ShareControl | null>;
};

export function ShareMenu({ target, ...props }: ShareMenuProps & { target: ShareTarget }) {
  if (target.kind === "canvas") return <CanvasShareMenu {...props} item={target.item} source={target.source} />;
  if (target.kind === "view") return <ViewShareMenu {...props} filePath={target.filePath} />;
  return <FileShareMenu {...props} target={target} />;
}

function CanvasShareMenu({ item, source, ...props }: ShareMenuProps & { item: CanvasHtmlItem; source: DisplayFileSource | null }) {
  return <ShareMenuButton {...props} control={useCanvasShareControl(item, source)} />;
}

function useTogetherControl(filePath: string): { control: ShareControl; offered: boolean; refused: boolean } {
  const viewId = useViewId(filePath);
  const status = useTogetherStatus(viewId);
  const link = status.value?.link;
  const live = status.value === undefined ? undefined : link ? { slug: link.slug, url: link.url, public: true } : null;
  const publish = useCallback(async () => {
    if (!viewId) throw new ShareUnavailableError(translateNow("shell.display.viewShare.notSynced"));
    return await backendClient.call("together.start", { viewId });
  }, [viewId]);
  const unpublish = useCallback(async (slug: string) => {
    await backendClient.call("together.stop", { slug });
  }, []);
  const control = useShareControl(live, publish, unpublish);
  const refusal = status.value?.refusal ?? null;
  return { control, offered: status.value !== undefined && refusal !== "not_app", refused: refusal !== null };
}

function ViewShareMenu({ filePath, ...props }: ShareMenuProps & { filePath: string }) {
  const copy = useViewShareControl(filePath);
  const together = useTogetherControl(filePath);
  if (!together.offered) return <ShareMenuButton {...props} control={copy} />;
  return <AppShareButton {...props} control={{ ...copy, together: together.refused ? undefined : together.control }} together={together.control} refused={together.refused} />;
}

const useControlRef = (controlRef: ShareMenuProps["controlRef"], control: ShareControl) => {
  useLayoutEffect(() => {
    if (!controlRef) return;
    controlRef.current = control;
  });
  useEffect(
    () => () => {
      if (controlRef) controlRef.current = null;
    },
    [controlRef],
  );
};

function AppShareButton({ id, anchor, variant, onAllLinks, onAppLinks = onAllLinks, controlRef, control, together, refused }: ShareMenuProps & { control: ShareControl; together: ShareControl; refused: boolean }) {
  const t = useT();
  const [localOpen, setLocalOpen] = useState(false);
  const { open, setOpen } = anchor ?? { open: localOpen, setOpen: setLocalOpen };
  useControlRef(controlRef, control);
  return (
    <Popover
      id={id}
      open={open}
      onOpenChange={setOpen}
      anchorTo={anchor?.id}
      side={anchor ? "top" : "bottom"}
      align={anchor ? "center" : "end"}
      sideOffset={6}
      width={500}
      pad={8}
      label={t("shell.display.canvasShare.share")}
      trigger={anchor ? undefined : (p) => <IconButton noWindowDrag id={p.id} variant={variant} icon={withStroke(Icons.stella.Link, 1.75)} label={t("shell.display.canvasShare.share")} active={p.open} expanded={p.open} busy={control.busy || together.busy} onPress={p.toggle} />}
    >
      <ShareChoice id={`${id}-choice`} together={together} copy={control} refused={refused} />
      {onAppLinks ? (
        <row px={4} pt={6}>
          <Button
            id={`${id}-all-links`}
            variant="ghost"
            size="sm"
            onPress={() => {
              setOpen(false);
              onAppLinks();
            }}
          >
            {t("shell.display.canvasShare.allSharedLinks")}
          </Button>
        </row>
      ) : null}
    </Popover>
  );
}

function FileShareMenu({ target, ...props }: ShareMenuProps & { target: FileShareTarget }) {
  return <ShareMenuButton {...props} control={useFileShareControl(target)} />;
}

function ShareMenuButton({ id, anchor, variant, onAllLinks, controlRef, control }: ShareMenuProps & { control: ShareControl }) {
  const t = useT();
  const [localOpen, setLocalOpen] = useState(false);
  const { open, setOpen } = anchor ?? { open: localOpen, setOpen: setLocalOpen };
  useControlRef(controlRef, control);
  return (
    <DropdownMenu
      id={id}
      open={open}
      onOpenChange={setOpen}
      anchorTo={anchor?.id}
      side={anchor ? "top" : "bottom"}
      align={anchor ? "center" : "end"}
      sideOffset={6}
      minW={196}
      trigger={(p) => anchor ? null : <IconButton noWindowDrag id={p.id} variant={variant} icon={withStroke(Icons.stella.Link, 1.75)} label={t("shell.display.canvasShare.share")} active={p.open} expanded={p.open} busy={control.busy} onPress={p.toggle} />}
    >
      {control.status === "public" ? (
        <>
          <MenuItem id={`${id}-copy-link`} icon={Icons.stella.Copy} onSelect={control.copyLink}>
            {t("shell.display.canvasShare.copyLink")}
          </MenuItem>
          <MenuItem id={`${id}-open`} icon={Icons.stella.ExternalLink} onSelect={control.openInBrowser}>
            {t("shell.display.canvasShare.openInBrowser")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem id={`${id}-stop`} icon={Icons.stella.Lock} destructive disabled={control.busy} onSelect={control.stopSharing}>
            {t("shell.display.canvasShare.stopSharing")}
          </MenuItem>
        </>
      ) : (
        <MenuItem id={`${id}-copy-public`} icon={Icons.stella.Globe} disabled={control.status === "loading" || control.busy} onSelect={control.copyPublicLink}>
          {t("contextMenu.copyPublicLink")}
        </MenuItem>
      )}
      {onAllLinks ? (
        <>
          <MenuSeparator />
          <MenuItem id={`${id}-all-links`} icon={Icons.stella.Link} onSelect={onAllLinks}>
            {t("shell.display.canvasShare.allSharedLinks")}
          </MenuItem>
        </>
      ) : null}
    </DropdownMenu>
  );
}

/** Right-click entries matching the Share menu. */
export const shareMenuSection = (control: ShareControl | null, t: (key: string) => string) => {
  if (!control || control.status === "loading") return null;
  const { together } = control;
  if (together && together.status !== "loading") {
    const shared = (way: ShareControl) => way.status === "public";
    return [
      { label: t("shell.display.viewShare.useTogether"), run: shared(together) ? together.copyLink : together.copyPublicLink },
      { label: t("shell.display.viewShare.sendCopy"), run: shared(control) ? control.copyLink : control.copyPublicLink },
    ];
  }
  if (control.status === "public") {
    return [
      { label: t("shell.display.canvasShare.copyLink"), run: control.copyLink },
      { label: t("shell.display.canvasShare.openInBrowser"), run: control.openInBrowser },
      { label: t("shell.display.canvasShare.stopSharing"), run: control.stopSharing },
    ];
  }
  return [{ label: t("contextMenu.copyPublicLink"), run: control.copyPublicLink }];
};

// ─── All shared links ───────────────────────────────────────────────────────

function LinkAction({ id, label, disabled = false, onPress, children }: { id: string; label: string; disabled?: boolean; onPress: () => void; children: ReactNode }) {
  const t = useTokens();
  return (
    <row
      id={id}
      role="button"
      label={label}
      h={28}
      px={10}
      align="center"
      shrink={false}
      radius={radius.full}
      opacity={disabled ? 0.5 : 1}
      {...(disabled ? { disabled: true } : { onPress, focusable: true, focusRing: focusRingFor(t), hover: t.c.ghostHover, press: t.c.ghostPress })}
    >
      {children}
    </row>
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
        if (link.view || link.document) await share.setVisibility({ slug: link.slug, visibility: "private", ...(link.document ? { document: link.document } : {}) });
        else await share.revoke({ slug: link.slug });
        showToast(t("shell.display.canvasShare.toasts.stoppedSharing"));
      } catch {
        showToast(t("shell.display.canvasShare.toasts.stopFailed"));
      } finally {
        setBusy(null);
      }
    },
    [share, t],
  );

  return (
    <col gap={8}>
      <text {...TEXT_MEDIUM} color={tk.c.textStrong}>
        {t("shell.display.canvasShare.allSharedLinks")}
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
            const name = link.title?.trim() || t("shell.display.canvasShare.untitled");
            return (
              <row key={link.slug} role="listitem" wrap align="center" gap={8} rowGap={4} pad={8} radius={radius.md} hover={l.rowHover}>
                <col grow={1} basis={210} minW={0} gap={2}>
                  <text {...TEXT_MEDIUM} color={tk.c.textStrong} nowrap truncate>
                    {name}
                  </text>
                  <text {...TEXT_POPOVER} color={tk.c.textWeak} nowrap truncate>
                    {link.url}
                  </text>
                  <text {...META} color={tk.c.textWeak}>
                    {link.together ? `${t("shell.display.viewShare.useTogether")} · ` : ""}
                    {link.expiresAt
                      ? t("shell.display.canvasShare.sharedWithExpiry", { shared: formatDate(link.createdAt), expires: formatDate(link.expiresAt) })
                      : t("shell.display.canvasShare.shared", { date: formatDate(link.createdAt) })}
                  </text>
                </col>
                <row shrink={false} align="center">
                  <LinkAction id={`canvas-share-copy-${link.slug}`} label={`${t("shell.display.canvasShare.copyLink")}. ${name}`} onPress={() => void copy(link.url)}>
                    <CopyLinkLabel copied={copied === link.url} color={tk.c.interactive} align="center" />
                  </LinkAction>
                  <LinkAction id={`canvas-share-take-down-${link.slug}`} label={`${t("shell.display.canvasShare.stopSharing")}. ${name}`} disabled={busy === link.slug} onPress={() => setRevoking(link)}>
                    <text {...ACTION} color={tk.c.textBase} nowrap>
                      {t("shell.display.canvasShare.stopSharing")}
                    </text>
                  </LinkAction>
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
        confirmLabel={t("shell.display.canvasShare.stopSharing")}
        onConfirm={() => (revoking ? onTakeDown(revoking) : undefined)}
      />
    </col>
  );
}

/**
 * `anchorTo` hangs it from another control (the viewer's More button) without making that control its trigger: a
 * trigger of its own wrapped round the More menu's would take the press that should close that menu and open this.
 */
export function SharedLinksPopover({ id, open, onOpenChange, renderTrigger, anchorTo, side = "bottom" }: { id: string; open: boolean; onOpenChange: (open: boolean) => void; renderTrigger?: (p: { id: string }) => ReactNode; anchorTo?: string; side?: "top" | "bottom" }) {
  return (
    <Popover id={id} open={open} onOpenChange={onOpenChange} side={side} align="end" sideOffset={6} width={500} anchorTo={anchorTo} trigger={renderTrigger && !anchorTo ? ({ id }) => renderTrigger({ id }) : undefined}>
      {open ? <SharedLinksPanel /> : null}
    </Popover>
  );
}

/** A Share menu standing on its own (a page or view outside the viewer), which also holds "All shared links". */
function StandaloneShare({ id, target, variant }: { id: string; target: ShareTarget; variant?: IconButtonVariant }) {
  const [linksOpen, setLinksOpen] = useState(false);
  return (
    <SharedLinksPopover
      id={`${id}-links`}
      open={linksOpen}
      onOpenChange={setLinksOpen}
      renderTrigger={(p) => (
        <box id={p.id}>
          <ShareMenu id={id} target={target} variant={variant} onAllLinks={() => setLinksOpen(true)} />
        </box>
      )}
    />
  );
}

export const CanvasShareBar = ({ item }: { item: CanvasHtmlItem }) => {
  const share = useCanvasShare();
  const source = useContext(DisplayFileSourceContext);
  if (!share) return null;
  const key = item.id.replace(/[^\w-]/gu, "_");
  return (
    <row id={`canvas-share-${key}`} absolute={{ top: 10, right: 12 }} raise={3} align="center" noWindowDrag>
      <StandaloneShare id={`canvas-share-menu-${key}`} target={{ kind: "canvas", item, source }} variant="glass" />
    </row>
  );
};

export const ViewShareBar = ({ filePath }: { filePath: string }) => {
  const share = useCanvasShare();
  if (!share) return null;
  const key = filePath.replace(/[^\w-]/gu, "_").slice(-60);
  return (
    <row id={`view-share-${key}`} align="center" noWindowDrag>
      <StandaloneShare id={`view-share-menu-${key}`} target={{ kind: "view", filePath }} />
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