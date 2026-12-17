import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowserViewBounds, BrowserViewLayout, BrowserViewState } from "@stella/contracts/desktop/browser-view";
import { useFileViewerStageOpen } from "@/features/workspace-display/file-viewer-store";
import { uiState } from "@/platform/ui-state";
import type { DesktopBrowserViewApi } from "@/shared/types/desktop";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { translateNow, useT } from "@/shared/i18n";
import { useActiveSidebarSection } from "@/features/workspace-display/sidebar-sections";
import { useDisplayPanelOpen } from "@/features/workspace-display/tab-store";
import { copyText } from "@/platform/context-menu";
import { normalizedHttpUrl } from "@/features/chat/lib/stella-web-links";
import agentCursor from "../../../public/stella-agent-cursor.png";
import { contextMenu } from "../../chat/context-menu";
import { Button, EmptyState, FIELD_RADIUS, Icon, IconButton, Icons, MANROPE_CH, Notice, type IconData } from "../../kit";
import { fontSize, look, mixOklch, useTokens, radius } from "../../theme";

const MANUAL_OWNER_ID = "stella:manual";
const SIGN_IN_HINT_DISMISSED_KEY = "stella-browser-sign-in-hint-dismissed";

const EMPTY_STATE: BrowserViewState = {
  connection: "checking",
  visibleOwnerId: MANUAL_OWNER_ID,
  owners: [{ id: MANUAL_OWNER_ID, kind: "manual", tabCount: 0, latest: false }],
  tabs: [],
};

type Rect = { x: number; y: number; w: number; h: number };

const browserViewApi = (): DesktopBrowserViewApi | null => window.desktop?.browserView ?? null;

const toBounds = (rect: Rect): BrowserViewBounds => ({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.max(0, Math.round(rect.w)), height: Math.max(0, Math.round(rect.h)) });

const boundsKey = (layout: BrowserViewLayout) =>
  `${layout.pageBounds.x},${layout.pageBounds.y},${layout.pageBounds.width},${layout.pageBounds.height}|` + `${layout.surfaceBounds.x},${layout.surfaceBounds.y},${layout.surfaceBounds.width},${layout.surfaceBounds.height}`;

const normalizeAddress = (raw: string): string | null => {
  const value = raw.trim();
  if (!value) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return value;
  if (/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.test(value)) return `http://${value}`;
  if (/^[^\s/]+\.[^\s]+/.test(value)) return `https://${value}`;
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
};

const isBrowserViewState = (value: unknown): value is BrowserViewState => {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BrowserViewState>;
  return (candidate.connection === "checking" || candidate.connection === "disconnected" || candidate.connection === "connected") && typeof candidate.visibleOwnerId === "string" && Array.isArray(candidate.owners) && Array.isArray(candidate.tabs);
};

const sanitizeOwnerSegment = (value: string) =>
  value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);

const conversationOwnerId = (conversationId: string | null | undefined) => {
  const ownerSegment = sanitizeOwnerSegment(conversationId ? `conversation-${conversationId}` : "");
  return ownerSegment ? `orchestrator-${ownerSegment}`.slice(0, 120) : MANUAL_OWNER_ID;
};

type LoginAction = "install" | "reconnect" | null;

const loginActionFor = (state: BrowserViewState): LoginAction => {
  if (state.connection !== "disconnected") return null;
  const reason = state.unavailableReason;
  if (reason === "bridge_missing") return null;
  if (!reason || reason === "extension_not_installed") return "install";
  return "reconnect";
};

const SM = look(fontSize.sm, 400);

function BrowserLoginBanner({ state, busy, onConnect, onReconnect, onDismiss }: { state: BrowserViewState; busy: boolean; onConnect: () => void; onReconnect: () => void; onDismiss: () => void }) {
  const t = useT();
  const tk = useTokens();
  if (state.connection !== "disconnected") return null;
  const bridgeMissing = state.unavailableReason === "bridge_missing";
  const action = loginActionFor(state);
  return (
    <row title={state.connectionError} shrink={false} minW={0} pt={2} pb={2} pl={12} pr={6} border={tk.c.borderWeak} borderSides={[0, 0, 1, 0]}>
      <Notice
        id="browser-section-login-banner"
        icon={bridgeMissing ? Icons.stella.AlertCircle : Icons.stella.KeyRound}
        size="sm"
        actions={action ? [{ id: "browser-section-login-link", label: action === "install" ? t("shell.browser.useMyLogins") : t("shell.browser.reconnectExtension"), busy, onPress: action === "install" ? onConnect : onReconnect }] : undefined}
        dismissLabel={t("shell.browser.dismiss")}
        onDismiss={onDismiss}
      >
        {bridgeMissing ? t("shell.browser.serviceMissing") : t("shell.browser.signInHint")}
      </Notice>
    </row>
  );
}

function StatusBlock({ role, icon, boxedIcon = false, title, body, children }: { role: "alert" | "status"; icon: IconData; boxedIcon?: boolean; title: string; body: string; children?: React.ReactNode }) {
  const tk = useTokens();
  return (
    <col role={role} grow={1} minH={0} align="center" justify="center" gap={10} py={28} px={22}>
      {boxedIcon ? (
        <box w={38} h={38} center radius={radius.xl} border={tk.c.borderWeak} fill={mixOklch(tk.c.foreground, 3, "transparent")}>
          <Icon icon={icon} size={21} strokeWidth={1.75} color={tk.c.textBase} />
        </box>
      ) : (
        <Icon icon={icon} size={22} strokeWidth={1.75} color={tk.c.textMuted} />
      )}
      <text {...look(fontSize.base, 600, { em: -0.01 })} color={tk.c.textStrong} textAlign="center" balance>
        {title}
      </text>
      <text {...look(fontSize.sm, 400, { lh: 1.5 })} maxW={32 * MANROPE_CH * fontSize.sm} color={tk.c.textWeak} textAlign="center" balance>
        {body}
      </text>
      {children}
    </col>
  );
}

function BrowserEmptyState({ state, error, busy, onCreateTab, onConnect, onReconnect }: { state: BrowserViewState; error?: string; busy: boolean; onCreateTab: () => void; onConnect: () => void; onReconnect: () => void }) {
  const t = useT();
  const action = loginActionFor(state);
  const body = error ? error : state.connection === "connected" ? t("shell.browser.emptyBodyConnected") : t("shell.browser.emptyBody");
  const secondaryAction =
    action && !error
      ? {
          label: busy ? t("shell.browser.connecting") : action === "install" ? t("shell.browser.useMyLogins") : t("shell.browser.reconnectExtension"),
          icon: Icons.stella.Globe,
          onClick: () => {
            if (!busy) (action === "install" ? onConnect : onReconnect)();
          },
        }
      : undefined;
  return (
    <EmptyState
      id="browser-empty"
      motif={error ? "unavailable" : "browser"}
      title={error ? t("shell.browser.openErrorTitle") : t("shell.browser.emptyTitle")}
      body={body}
      action={{ label: t("shell.browser.newTab"), icon: Icons.stella.Plus, onClick: onCreateTab }}
      secondaryAction={secondaryAction}
    />
  );
}

function BrowserPageError({ error, onRetry }: { error: string; onRetry: () => void }) {
  const t = useT();
  return (
    <StatusBlock role="alert" icon={Icons.stella.AlertCircle} title={t("shell.browser.pageErrorTitle")} body={error}>
      <box mt={2}>
        <Button variant="primary" onPress={onRetry}>
          {t("common.tryAgain")}
        </Button>
      </box>
    </StatusBlock>
  );
}

type BrowserTab = BrowserViewState["tabs"][number];

function BrowserTabShell({ tab, active, frozenWidth, others, onLayout, onClose }: { tab: BrowserTab; active: boolean; frozenWidth: number | null; others: BrowserTab[]; onLayout: (id: string, w: number) => void; onClose: (tab: BrowserTab) => void }) {
  const t = useT();
  const tk = useTokens();
  const close = (entry: BrowserTab) => void browserViewApi()?.closeTab({ tabId: entry.id, ownerId: entry.ownerId });
  const title = tab.title || t("shell.browser.newTabTitle");
  return (
    <row
      id={`browser-tab-${tab.id}`}
      shrink={frozenWidth === null}
      w={frozenWidth ?? 154}
      minW={frozenWidth ?? 76}
      maxW={frozenWidth ?? 180}
      h={27}
      clip={0}
      corners={[7, 7, 0, 0]}
      fill={active ? tk.c.background : undefined}
      border={active ? tk.c.borderWeak : undefined}
      hover={active ? undefined : mixOklch(tk.c.foreground, 5, "transparent")}
      hoverGroup
      enter={{ opacity: 0, y: 3, scale: 0.98, dur: 0.16 }}
      onSize={(r) => onLayout(tab.id, r.w)}
      onContextMenu={contextMenu(() => {
        const url = normalizedHttpUrl(tab.url ?? "");
        return [
          [{ label: translateNow("contextMenu.reload"), run: () => browserViewApi()?.reload({ tabId: tab.id, ownerId: tab.ownerId }) }],
          ...(url
            ? [
                [
                  { label: translateNow("contextMenu.openInYourBrowser"), run: () => window.desktop?.system?.openExternal?.(url) },
                  { label: translateNow("contextMenu.copyLink"), run: () => copyText(url) },
                ],
              ]
            : []),
          [
            { label: translateNow("contextMenu.closeTab"), run: () => close(tab) },
            { label: translateNow("contextMenu.closeOtherTabs"), enabled: others.length > 0, run: () => others.forEach(close) },
          ],
        ];
      })}
    >
      <row role="tab" label={title} selected={active} title={tab.title || tab.url || t("shell.browser.newTabTitle")} focusable grow={1} minW={0} align="center" gap={6} pl={8} pr={25} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.sm }} onPress={() => void browserViewApi()?.selectTab({ tabId: tab.id, ownerId: tab.ownerId, activate: true })}>
        {tab.faviconUrl ? <image src={tab.faviconUrl} label="" w={13} h={13} fit="contain" shrink={false} /> : <Icon icon={Icons.stella.Globe} size={13} strokeWidth={1.75} color={active ? tk.c.textStrong : tk.c.textWeak} />}
        <text {...SM} minW={0} shrink color={active ? tk.c.textStrong : tk.c.textWeak} hoverColor={tk.c.textStrong} nowrap truncate>
          {title}
        </text>
        {tab.agentActive ? (
          <row grow={1} justify="end">
            <image src={agentCursor} label={t("shell.browser.taskUsingTab")} title={t("shell.browser.taskUsingTab")} w={12} h={12.5} fit="contain" inert />
          </row>
        ) : null}
      </row>
      <box
        role="button"
        label={tab.title ? t("shell.browser.closeTab", { title: tab.title }) : t("shell.browser.closeUntitledTab")}
        focusable
        absolute={{ top: 5, right: 5 }}
        w={17}
        h={17}
        center
        radius={radius.xs}
        opacity={active ? 1 : undefined}
        hoverOpacity={active ? undefined : [0, 1]}
        hover={mixOklch(tk.c.foreground, 8, "transparent")}
        focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.xs }}
        onPress={() => onClose(tab)}
      >
        <Icon icon={Icons.stella.X} size={12} strokeWidth={1.8} color={active ? tk.c.textStrong : tk.c.textWeak} />
      </box>
    </row>
  );
}

const LOADING_BAR = 0.38;

export function BrowserSection() {
  const t = useT();
  const tk = useTokens();
  const chat = useChatRuntime();
  const activeSection = useActiveSidebarSection();
  const panelOpen = useDisplayPanelOpen();
  const fileStageOpen = useFileViewerStageOpen();
  const visible = panelOpen && activeSection === "browser" && !fileStageOpen;
  const [state, setState] = useState<BrowserViewState>(EMPTY_STATE);
  const [connectingExtension, setConnectingExtension] = useState(false);
  const [reconnectingLogins, setReconnectingLogins] = useState(false);
  const [loginBannerDismissed, setLoginBannerDismissed] = useState(() => uiState.getItem(SIGN_IN_HINT_DISMISSED_KEY) === "1");
  const [localError, setLocalError] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [addressFocused, setAddressFocused] = useState(false);
  const surfaceRect = useRef<Rect | null>(null);
  const pageRect = useRef<Rect | null>(null);
  const showPage = useRef(false);
  const [chromeWidth, setChromeWidth] = useState(0);
  const chromeWidthNow = useRef(0);
  const tabWidths = useRef(new Map<string, number>());
  const [frozenWidths, setFrozenWidths] = useState<Map<string, number> | null>(null);
  const shownRef = useRef(false);
  const initializedRef = useRef(false);
  const lastKeyRef = useRef("");
  const mountedRef = useRef(true);
  const scopedOwnerId = useMemo(() => conversationOwnerId(chat.conversation.conversationId), [chat.conversation.conversationId]);

  const activeTab = useMemo(() => state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null, [state.activeTabId, state.tabs]);
  const activeTabId = activeTab?.id ?? null;

  useEffect(() => {
    setAddress(activeTab?.url ?? "");
  }, [activeTab?.id, activeTab?.url]);

  useEffect(() => {
    if (tabWidths.current.size === 0) return;
    const liveIds = new Set(state.tabs.map((tab) => tab.id));
    for (const id of tabWidths.current.keys()) {
      if (!liveIds.has(id)) tabWidths.current.delete(id);
    }
  }, [state.tabs]);

  useEffect(() => {
    mountedRef.current = true;
    const api = browserViewApi();
    if (!api) {
      setState({ ...EMPTY_STATE, connection: "disconnected" });
      return () => {
        mountedRef.current = false;
      };
    }
    const unsubscribe = api.onState((next) => {
      if (!mountedRef.current) return;
      setState(next);
      setLocalError(null);
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
      if (shownRef.current) void api.hide();
      shownRef.current = false;
    };
  }, []);

  const connect = useCallback(async (reconnect = false) => {
    const api = browserViewApi();
    if (!api) return;
    setLocalError(null);
    try {
      const next = await api.connect(reconnect ? { reconnect: true } : {});
      if (mountedRef.current && isBrowserViewState(next)) setState(next);
    } catch (error) {
      if (mountedRef.current) setLocalError(error instanceof Error ? error.message : translateNow("shell.browser.errors.prepare"));
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    const api = browserViewApi();
    if (!api) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      void api
        .setOwnerScope({})
        .then((next) => {
          if (mountedRef.current && isBrowserViewState(next)) setState(next);
        })
        .catch((error: unknown) => {
          if (mountedRef.current) setLocalError(error instanceof Error ? error.message : translateNow("shell.browser.errors.selectTabs"));
        });
      void api
        .getState()
        .then((next) => {
          if (mountedRef.current) setState(next);
        })
        .catch((error: unknown) => {
          if (mountedRef.current) setLocalError(error instanceof Error ? error.message : translateNow("shell.browser.errors.check"));
        });
    }
    void connect();
  }, [connect, visible]);

  const shouldShow = visible && Boolean(activeTabId) && !state.error && !localError;

  const placePage = useCallback(() => {
    const api = browserViewApi();
    if (!api) return;
    const page = pageRect.current;
    const surface = surfaceRect.current;
    if (!showPage.current || !page || !surface) {
      if (shownRef.current) void api.hide();
      shownRef.current = false;
      lastKeyRef.current = "";
      return;
    }
    const layout = { pageBounds: toBounds(page), surfaceBounds: toBounds(surface) };
    if (layout.pageBounds.width <= 0 || layout.pageBounds.height <= 0 || layout.surfaceBounds.width <= 0 || layout.surfaceBounds.height <= 0) return;
    const key = boundsKey(layout);
    if (key === lastKeyRef.current && shownRef.current) return;
    lastKeyRef.current = key;
    if (shownRef.current) void api.setLayout(layout);
    else {
      shownRef.current = true;
      void api.show(layout);
    }
  }, []);
  useEffect(() => {
    showPage.current = shouldShow;
    placePage();
  }, [placePage, shouldShow]);
  useEffect(() => {
    if (visible) setChromeWidth(chromeWidthNow.current);
  }, [visible]);

  const requestExtension = useCallback(async () => {
    const api = browserViewApi();
    if (!api || connectingExtension) return;
    setConnectingExtension(true);
    setLocalError(null);
    try {
      await api.requestExtensionConnect();
      await connect();
    } catch (error) {
      if (mountedRef.current) setLocalError(error instanceof Error ? error.message : translateNow("shell.browser.errors.connectExtension"));
    } finally {
      if (mountedRef.current) setConnectingExtension(false);
    }
  }, [connect, connectingExtension]);

  const runTabAction = useCallback(
    (action: (api: DesktopBrowserViewApi, tabId: string, ownerId: string) => Promise<unknown>) => {
      if (!activeTab) return;
      const api = browserViewApi();
      if (!api) return;
      setLocalError(null);
      void action(api, activeTab.id, activeTab.ownerId).catch((error: unknown) => {
        if (mountedRef.current) setLocalError(error instanceof Error ? error.message : translateNow("shell.browser.errors.action"));
      });
    },
    [activeTab],
  );

  const createConversationTab = useCallback(() => {
    const api = browserViewApi();
    if (!api) return;
    setLocalError(null);
    void api
      .createTab({ ownerId: scopedOwnerId, activate: true })
      .then((next) => {
        if (mountedRef.current && isBrowserViewState(next)) setState(next);
      })
      .catch((error: unknown) => {
        if (mountedRef.current) setLocalError(error instanceof Error ? error.message : translateNow("shell.browser.errors.createTab"));
      });
  }, [scopedOwnerId]);

  const navigate = () => {
    const url = normalizeAddress(address);
    if (!url) return;
    runTabAction((api, tabId, ownerId) => api.navigate({ tabId, url, ownerId }));
  };

  const closeTab = (tab: BrowserTab) => {
    if (state.tabs.length > 1) setFrozenWidths((current) => current ?? new Map(tabWidths.current));
    void browserViewApi()?.closeTab({ tabId: tab.id, ownerId: tab.ownerId });
  };

  const error = localError ?? state.error;
  const retryPage = () => {
    setLocalError(null);
    runTabAction((api, tabId, ownerId) => api.reload({ tabId, ownerId }));
  };
  const loginBusy = connectingExtension || reconnectingLogins;
  const reconnectLogins = () => {
    setReconnectingLogins(true);
    void connect(true).finally(() => {
      if (mountedRef.current) setReconnectingLogins(false);
    });
  };
  const dismissLoginBanner = () => {
    uiState.setItem(SIGN_IN_HINT_DISMISSED_KEY, "1");
    setLoginBannerDismissed(true);
  };

  const chromeFill = mixOklch(tk.c.background, 96, tk.c.foreground);
  const barWidth = chromeWidth * LOADING_BAR;

  return (
    <col id="browser-section" role="region" label={t("shell.dock.browser")} grow={1} minW={0} minH={0} clip={0} onLayout={(r) => { surfaceRect.current = r; placePage(); }}>
      {activeTab ? (
        <>
          <col id="browser-section-chrome" shrink={false} raise={2} fill={chromeFill} border={tk.c.borderWeak} borderSides={[0, 0, 1, 0]} onSize={(r) => { chromeWidthNow.current = r.w; if (visible) setChromeWidth(r.w); }}>
            <row id="browser-section-tabs" role="tablist" label={t("shell.browser.tabsLabel")} align="end" gap={2} minW={0} h={32} pt={4} px={6} scrollX onHover={(inside) => (!inside ? setFrozenWidths(null) : undefined)}>
              {state.tabs.map((tab) => (
                <BrowserTabShell key={tab.id} tab={tab} active={tab.id === activeTab.id} frozenWidth={frozenWidths?.get(tab.id) ?? null} others={state.tabs.filter((entry) => entry.id !== tab.id)} onLayout={(id, w) => tabWidths.current.set(id, w)} onClose={closeTab} />
              ))}
              <box selfAlign="center" mx={2} mb={1}>
                <IconButton id="browser-section-new-tab" label={t("shell.browser.newTabTitle")} icon={Icons.stella.Plus} onPress={createConversationTab} />
              </box>
            </row>
            <row id="browser-section-navigation" align="center" gap={2} h={36} pt={4} px={6} pb={5}>
              <IconButton id="browser-section-back" label={t("shell.browser.goBack")} title={t("shell.browser.back")} icon={Icons.stella.ArrowLeft} disabled={!activeTab.canGoBack} onPress={() => runTabAction((api, tabId, ownerId) => api.goBack({ tabId, ownerId }))} />
              <IconButton id="browser-section-forward" label={t("shell.browser.goForward")} title={t("shell.browser.forward")} icon={Icons.stella.ArrowRight} disabled={!activeTab.canGoForward} onPress={() => runTabAction((api, tabId, ownerId) => api.goForward({ tabId, ownerId }))} />
              <IconButton id="browser-section-reload" label={t("shell.browser.reloadPage")} title={t("shell.browser.reload")} icon={Icons.stella.RefreshCw} busy={activeTab.loading} onPress={() => runTabAction((api, tabId, ownerId) => api.reload({ tabId, ownerId }))} />
              <row
                id="browser-section-address"
                grow={1}
                align="center"
                gap={6}
                minW={76}
                h={27}
                ml={3}
                px={9}
                radius={FIELD_RADIUS}
                border={addressFocused ? tk.c.interactive : tk.c.borderWeak}
                fill={addressFocused ? tk.c.background : mixOklch(tk.c.foreground, 3.5, "transparent")}
                shadows={addressFocused ? tk.shadow.fieldFocus : undefined}
                motion={{ dur: 0.12 }}
              >
                <Icon icon={Icons.stella.Globe} size={13} strokeWidth={1.7} color={addressFocused ? tk.c.textBase : tk.c.textWeak} />
                <input id="browser-section-address-input" grow={1} minW={0} value={address} label={t("shell.browser.address")} inputMode="url" spellcheck={false} selectOnFocus {...SM} color={tk.c.textBase} onInput={setAddress} onSubmit={navigate} onFocus={(focused) => setAddressFocused(focused)} />
              </row>
            </row>
            {activeTab.loading && barWidth > 0 ? (
              <box absolute={{ left: 0, right: 0, bottom: -1 }} h={2} clip={0} inert>
                <box w={barWidth} h="full" radius={radius.full} fill={tk.c.primary} loop={{ kind: "slide", essential: true, period: 1.15, from: [-1.1 * barWidth, 0], to: [3.65 * barWidth, 0] }} />
              </box>
            ) : null}
          </col>
          {loginBannerDismissed ? null : <BrowserLoginBanner state={state} busy={loginBusy} onConnect={() => void requestExtension()} onReconnect={reconnectLogins} onDismiss={dismissLoginBanner} />}
          <col id="browser-section-page" role="document" grow={1} minW={0} minH={0} clip={0} fill={tk.c.background} onLayout={(r) => { pageRect.current = r; placePage(); }}>
            {error ? <BrowserPageError error={error} onRetry={retryPage} /> : null}
          </col>
        </>
      ) : (
        <BrowserEmptyState state={state} error={error ?? undefined} busy={loginBusy} onCreateTab={createConversationTab} onConnect={() => void requestExtension()} onReconnect={reconnectLogins} />
      )}
    </col>
  );
}
