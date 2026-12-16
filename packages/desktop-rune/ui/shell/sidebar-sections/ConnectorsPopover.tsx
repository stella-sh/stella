import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { NativeIntegration } from "@/shared/types/desktop";
import { translateNow, useT, useTPlural } from "@/shared/i18n";
import { Button, ConfirmDialog, EmptyState, Icon, Icons, Popover, PopoverHeader, TextField } from "../../kit";
import { fontSize, look, mix, mixOklch, radius, useTokens, weight, derive, type Tokens } from "../../theme";

const connectorsLook = (t: Tokens) =>
  derive(t, "connectors-popover", (k) => ({
    rowHover: mixOklch(k.c.foreground, 5, "transparent"),
    iconFallbackFill: mixOklch(k.c.foreground, 10, "transparent"),
    enabledBorder: mix(k.c.accent, 55, k.c.border),
    enabledFill: mix(k.c.accent, 12, "transparent"),
    primaryBadgeFill: mix(k.c.accent, 14, "transparent"),
  }));

type Phase = "idle" | "loading" | "ready" | "error";
type NativeIntegrationsApi = NonNullable<typeof window.desktop>["nativeIntegrations"];

const SM = look(fontSize.sm, weight.regular);
const META = look(fontSize.xs, weight.regular);
const MAX_H = 420;
const HEAD_H = 2 + 26 + 8;
const LIST_MAX_H = MAX_H - 2 - 12 * 2 - HEAD_H;

export function ConnectorsPopover({
  open,
  onOpenChange,
  side = "top",
  align = "end",
  anchor,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  anchor: string;
}) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const [phase, setPhase] = useState<Phase>("idle");
  const [connectors, setConnectors] = useState<NativeIntegration[]>([]);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [accountErrors, setAccountErrors] = useState<Readonly<Record<string, string>>>({});
  const [query, setQuery] = useState("");
  const [removing, setRemoving] = useState<{ connector: NativeIntegration; key: string; account: string; label: string } | null>(null);

  const load = useCallback(async () => {
    const api = window.desktop?.nativeIntegrations;
    if (!api?.list) {
      setPhase("error");
      return;
    }
    setPhase((current) => (current === "ready" ? current : "loading"));
    try {
      const list = await api.list();
      setConnectors([...list].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name)));
      setPhase("ready");
    } catch {
      setPhase("error");
    }
  }, []);

  useEffect(() => {
    if (open) void load();
    else setQuery("");
  }, [load, open]);

  const searchIndex = useMemo(
    () =>
      connectors.map((connector) => ({
        connector,
        haystack: `${connector.name} ${connector.category} ${connector.description}`.toLowerCase(),
      })),
    [connectors],
  );

  const visibleConnectors = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return connectors;
    return searchIndex.filter((entry) => entry.haystack.includes(trimmed)).map((entry) => entry.connector);
  }, [connectors, searchIndex, query]);

  const markBusy = (key: string, busy: boolean) =>
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });

  const changeAccounts = useCallback(async (connector: NativeIntegration, busyKey: string, run: (api: NativeIntegrationsApi) => Promise<NativeIntegration>) => {
    const api = window.desktop?.nativeIntegrations;
    if (!api) return;
    markBusy(busyKey, true);
    setAccountErrors((current) => {
      const next = { ...current };
      delete next[connector.id];
      return next;
    });
    try {
      const updated = await run(api);
      setConnectors((current) => current.map((entry) =>
        entry.id === updated.id ? updated : { ...entry, accounts: updated.accounts },
      ));
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "") : translateNow("shell.connectors.genericError");
      setAccountErrors((current) => ({ ...current, [connector.id]: message }));
    } finally {
      markBusy(busyKey, false);
    }
  }, []);

  const status = (children: ReactNode, role?: "status" | "alert") => (
    <row role={role} align="center" gap={8} pt={10} pr={12} pb={12} pl={6}>
      {children}
    </row>
  );
  const statusText = (text: string) => (
    <text {...SM} color={tk.c.textWeak}>
      {text}
    </text>
  );
  const l = connectorsLook(tk);
  const enabledPill = { border: l.enabledBorder, fill: l.enabledFill, color: tk.c.textStrong };
  const pill = (enabled: boolean) => ({
    h: 24,
    px: 10 + 1,
    shrink: false,
    center: true,
    radius: radius.full,
    border: enabled ? enabledPill.border : tk.c.border,
    fill: enabled ? enabledPill.fill : undefined,
  });
  const pillText = (enabled: boolean) => ({ ...look(fontSize.xs, weight.medium), color: enabled ? enabledPill.color : tk.c.textWeak });

  return (
    <Popover id="connectors-popover" open={open} onOpenChange={onOpenChange} anchorTo={anchor} side={side} align={align} sideOffset={8} width={320} maxH={MAX_H} padded={false}>
        <col w="full" pad={12} pr={0}>
          <box shrink={false} pt={2} pr={12} pb={8} pl={6}>
            <PopoverHeader
              id="connectors-popover-head"
              title={t("shell.connectors.title")}
              trailing={
                <box w={196}>
                  <TextField id="connectors-popover-search" icon={Icons.stella.Search} value={query} placeholder={t("shell.connectors.searchPlaceholder")} label={t("shell.connectors.searchLabel")} hideLabel disabled={phase !== "ready"} onValueChange={setQuery} />
                </box>
              }
            />
          </box>
          {phase === "loading" || phase === "idle" ? (
            status(
              <>
                <Icon icon={Icons.stella.LoaderCircle} size={16} strokeWidth={2} color={tk.c.textMuted} spin={0.8} />
                {statusText(t("shell.connectors.loading"))}
              </>,
              "status",
            )
          ) : phase === "error" ? (
            status(statusText(t("shell.connectors.desktopRequired")), "alert")
          ) : connectors.length === 0 ? (
            <EmptyState id="connectors-popover-empty" motif="apps" size="compact" title={t("shell.connectors.empty")} />
          ) : visibleConnectors.length === 0 ? (
            <EmptyState id="connectors-popover-no-matches" motif="search" size="compact" title={t("shell.connectors.noMatchesTitle")} detail={t("shell.quotedQuery", { query: query.trim() })} />
          ) : (
            <col id="connectors-popover-list" role="list" gap={1} maxH={LIST_MAX_H} scrollY>
              {visibleConnectors.map((connector) => {
                const busy = busyIds.has(connector.id);
                const reconnect = connector.needsReconnect || (connector.enabled && !connector.accounts?.length);
                const primary = connector.accounts?.find((account) => account.primary);
                const showAccounts = connector.multiAccount && connector.enabled && !reconnect;
                const accounts = showAccounts ? (connector.accounts ?? []) : [];
                const addKey = `${connector.id}:add`;
                const addBusy = busyIds.has(addKey);
                return (
                  <col key={connector.id} role="listitem">
                    <row align="center" gap={10} minH={40} py={5} px={6} radius={radius.md} hoverFill={l.rowHover}>
                      {connector.iconUrl ? (
                        <box w={22} h={22} shrink={false} radius={radius.sm} clip={radius.sm}>
                          <image a11yHidden src={connector.iconUrl} w={22} h={22} fit="contain" />
                        </box>
                      ) : (
                        <box w={22} h={22} shrink={false} center radius={radius.sm} fill={l.iconFallbackFill} inert>
                          <text {...look(fontSize.xs, weight.semibold)} color={tk.c.textWeak}>
                            {connector.name.slice(0, 1).toUpperCase()}
                          </text>
                        </box>
                      )}
                      <col grow={1} w={0} minW={0} gap={1}>
                        <text {...SM} color={tk.c.textStrong} nowrap truncate>
                          {connector.name}
                        </text>
                        <text {...META} color={tk.c.textWeak} nowrap truncate title={reconnect ? primary?.label : undefined}>
                          {reconnect && primary ? primary.label : connector.toolCount > 0 ? tPlural("shell.connectors.categoryTools", connector.toolCount, { category: connector.category }) : connector.category}
                        </text>
                      </col>
                      {reconnect ? (
                        <Button size="sm" variant="ghost" busy={busy} onPress={() => void changeAccounts(connector, connector.id, (api) => api.enable({ id: connector.id }))}>
                          {connector.id === "gmail" ? t("email.section.reconnect") : t("cloudConnector.connect")}
                        </Button>
                      ) : connector.connectable ? (
                        <box role="button" {...pill(connector.enabled)} disabled={busy} cursor="default" onPress={() => void changeAccounts(connector, connector.id, (api) => connector.enabled ? api.disable({ id: connector.id }) : api.enable({ id: connector.id }))}>
                          <text {...pillText(connector.enabled)}>{busy ? "…" : connector.enabled ? t("shell.connectors.on") : t("shell.connectors.off")}</text>
                        </box>
                      ) : connector.enabled ? (
                        <box {...pill(true)}>
                          <text {...pillText(true)}>{t("shell.connectors.on")}</text>
                        </box>
                      ) : null}
                    </row>
                    {showAccounts ? (
                      <col role="list" label={t("shell.connectors.accountsLabel", { connector: connector.name })} gap={2} mb={6} ml={38} pr={6}>
                        {accounts.map((account) => {
                          const key = `${connector.id}:${account.id}`;
                          const accountBusy = busyIds.has(key);
                          const accountRef = account.email ?? account.id;
                          return (
                            <row key={account.id} role="listitem" align="center" gap={8} minH={24}>
                              <text
                                {...look(fontSize.sm, weight.regular)}
                                color={account.connected ? tk.c.textStrong : tk.c.textWeaker}
                                strike={!account.connected}
                                grow={1}
                                w={0}
                                minW={0}
                                nowrap
                                truncate
                                title={account.email ?? account.label}
                              >
                                {account.email ?? account.label}
                              </text>
                              {account.primary ? (
                                <box shrink={false} py={1} px={7} radius={radius.full} fill={l.primaryBadgeFill}>
                                  <text {...look(fontSize["2xs"], weight.medium)} color={tk.c.textStrong}>
                                    {t("shell.connectors.primary")}
                                  </text>
                                </box>
                              ) : (
                                <Button size="sm" variant="ghost" disabled={accountBusy} onPress={() => void changeAccounts(connector, key, (api) => api.setPrimaryAccount({ id: connector.id, account: accountRef }))}>
                                    {t("shell.connectors.setPrimary")}
                                  </Button>
                              )}
                              <Button size="sm" variant="danger" busy={accountBusy} onPress={() => setRemoving({ connector, key, account: accountRef, label: account.email ?? account.label })}>
                                  {t("shell.connectors.removeAccount")}
                                </Button>
                            </row>
                          );
                        })}
                        <row role="listitem" align="center" minH={24}>
                          <Button size="sm" variant="ghost" icon={Icons.stella.Plus} busy={addBusy} onPress={() => void changeAccounts(connector, addKey, (api) => api.addAccount({ id: connector.id }))}>
                            {t("shell.connectors.addAccount")}
                          </Button>
                        </row>
                      </col>
                    ) : null}
                    {accountErrors[connector.id] ? (
                      <text role="alert" {...look(fontSize.xs, weight.regular, { lh: 1.35 })} color={tk.c.danger}>
                        {accountErrors[connector.id]}
                      </text>
                    ) : null}
                  </col>
                );
              })}
            </col>
          )}
        </col>
        <ConfirmDialog
          id="connectors-remove-account-confirm"
          open={removing !== null}
          onOpenChange={(next) => {
            if (!next) setRemoving(null);
          }}
          title={removing ? t("shell.connectors.removeAccountTitle", { account: removing.label }) : ""}
          body={removing ? t("shell.connectors.removeAccountBody", { connector: removing.connector.name }) : undefined}
          confirmLabel={t("shell.connectors.removeAccount")}
          onConfirm={() => (removing ? changeAccounts(removing.connector, removing.key, (api) => api.removeAccount({ id: removing.connector.id, account: removing.account })) : undefined)}
        />
    </Popover>
  );
}

