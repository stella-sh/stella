import { useCallback, useEffect, useMemo, useState } from "react";
import type { NativeIntegration } from "@/shared/types/desktop";
import { translateNow, useLocale, useT } from "@/shared/i18n";
import { Button, ConfirmDialog, DropdownMenu, Icon, IconButton, Icons, MenuItem, Switch, TextField, type IconData } from "../../kit";
import { SettingsTabHeader } from "../AiryControls";
import { SettingsCard, SettingsCardDesc, SettingsRow, SettingsTabContent } from "../parts";
import { useSettings } from "../settings.styles";

type NativeIntegrationsApi = NonNullable<typeof window.desktop>["nativeIntegrations"];
type NativeIntegrationAccount = NonNullable<NativeIntegration["accounts"]>[number];
type Phase = "loading" | "ready" | "error";
type AccountAction = { connector: NativeIntegration; account: NativeIntegrationAccount };

const TITLE_KEY = "shell.connectors.title";
const PROVIDER_NAMES: Record<NativeIntegration["provider"], string> = { "google-workspace": "Google" };
const KNOWN_CONNECTORS: Record<string, { icon: IconData; aboutKey: string }> = {
  gmail: { icon: Icons.stella.Mail, aboutKey: "shell.connectors.about.gmail" },
  googlecalendar: { icon: Icons.stella.Calendar, aboutKey: "shell.connectors.about.googlecalendar" },
  googledocs: { icon: Icons.stella.FileText, aboutKey: "shell.connectors.about.googledocs" },
  googledrive: { icon: Icons.stella.Folder, aboutKey: "shell.connectors.about.googledrive" },
};

const accountName = (account: NativeIntegrationAccount) => account.email ?? account.label;
const hasAccount = (connector: NativeIntegration) => Boolean(connector.accounts?.length);

const failureMessage = (error: unknown, name: string) => {
  const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "") : "";
  if (/\bcancell?ed\b|\baccess_denied\b/iu.test(message)) return null;
  if (message.startsWith("Could not connect ")) return translateNow("cloudConnector.errors.decision", { name });
  return message || translateNow("shell.connectors.genericError");
};

export function ConnectorsTab() {
  const s = useSettings();
  const t = useT();
  const locale = useLocale();
  const [phase, setPhase] = useState<Phase>("loading");
  const [connectors, setConnectors] = useState<readonly NativeIntegration[]>([]);
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AccountAction | null>(null);

  const load = useCallback(async () => {
    setPhase("loading");
    try {
      const list = await window.desktop!.nativeIntegrations.list();
      setConnectors([...list].sort((a, b) => a.name.localeCompare(b.name)));
      setPhase("ready");
    } catch {
      setPhase("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const aboutOf = useCallback(
    (connector: NativeIntegration) => {
      const known = KNOWN_CONNECTORS[connector.id];
      return known ? t(known.aboutKey) : connector.description;
    },
    [t],
  );

  const visible = useMemo(() => {
    const wanted = query.trim().toLowerCase();
    if (!wanted) return connectors;
    return connectors.filter((connector) =>
      [connector.name, connector.category, aboutOf(connector), ...(connector.accounts ?? []).map(accountName)]
        .join(" ")
        .toLowerCase()
        .includes(wanted),
    );
  }, [connectors, query, aboutOf]);

  const accountGroups = useMemo(() => {
    const byProvider = new Map<NativeIntegration["provider"], NativeIntegration>();
    for (const connector of visible) {
      if (connector.multiAccount && hasAccount(connector) && !byProvider.has(connector.provider)) byProvider.set(connector.provider, connector);
    }
    return [...byProvider.values()];
  }, [visible]);

  const change = async (key: string, name: string, next: boolean, run: (api: NativeIntegrationsApi) => Promise<NativeIntegration>) => {
    setPending((current) => new Map(current).set(key, next));
    setErrors(({ [key]: _, ...rest }) => rest);
    try {
      const updated = await run(window.desktop!.nativeIntegrations);
      setConnectors((current) =>
        current.map((entry) => (entry.id === updated.id ? updated : entry.provider === updated.provider ? { ...entry, accounts: updated.accounts } : entry)),
      );
    } catch (error) {
      const message = failureMessage(error, name);
      if (message) setErrors((current) => ({ ...current, [key]: message }));
    } finally {
      setPending((current) => {
        const rest = new Map(current);
        rest.delete(key);
        return rest;
      });
    }
  };

  const setEnabled = (connector: NativeIntegration, enabled: boolean) =>
    void change(connector.id, connector.name, enabled, (api) => (enabled ? api.enable({ id: connector.id }) : api.disable({ id: connector.id })));

  const signInNote = (name: string) => t("cloudConnector.connecting", { name });

  const connectorRow = (connector: NativeIntegration) => {
    const next = pending.get(connector.id);
    const signingIn = next === true && !hasAccount(connector);
    const reconnect = connector.needsReconnect || (connector.enabled && !hasAccount(connector));
    const error = errors[connector.id];
    const known = KNOWN_CONNECTORS[connector.id];
    return (
      <SettingsRow key={connector.id}>
        <Icon icon={known?.icon ?? Icons.stella.Plug} size={18} color={s.settingsRowSublabel.color} />
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {connector.name}
          </text>
          <text w="full" {...s.settingsRowSublabel} {...(error ? s.settingsCardDescError : null)} role={error ? "alert" : signingIn ? "status" : undefined}>
            {error ?? (signingIn ? signInNote(connector.name) : aboutOf(connector))}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          {reconnect ? (
            <Button id={`settings-connector-reconnect-${connector.id}`} size="sm" busy={next === true} onPress={() => setEnabled(connector, true)}>
              {t("shell.connectors.reconnect")}
            </Button>
          ) : null}
          <Switch
            id={`settings-connector-${connector.id}`}
            checked={next ?? connector.enabled}
            disabled={signingIn || !connector.connectable}
            label={connector.name}
            hideLabel
            onCheckedChange={(enabled) => {
              if (next === undefined) setEnabled(connector, enabled);
            }}
          />
        </row>
      </SettingsRow>
    );
  };

  const accountRow = (connector: NativeIntegration, account: NativeIntegrationAccount) => {
    const name = accountName(account);
    const key = `${connector.provider}:${account.id}`;
    return (
      <SettingsRow key={key}>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel} nowrap truncate title={name}>
            {name}
          </text>
          {errors[key] ? (
            <text w="full" {...s.settingsRowSublabel} {...s.settingsCardDescError} role="alert">
              {errors[key]}
            </text>
          ) : null}
        </col>
        <row {...s.settingsRowControl}>
          {account.primary && connector.accounts!.length > 1 ? <text {...s.settingsRowSublabel} mt={0}>{t("shell.connectors.primary")}</text> : null}
          <DropdownMenu
            id={`settings-connector-account:${key}`}
            open={menu === key}
            onOpenChange={(open) => setMenu(open ? key : null)}
            align="end"
            trigger={(trigger) => (
              <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} size="sm" label={t("settings.engineAccounts.moreLabel", { name })} expanded={trigger.open} busy={pending.has(key)} onPress={trigger.toggle} />
            )}
          >
            {account.primary ? null : (
              <MenuItem onSelect={() => void change(key, name, true, (api) => api.setPrimaryAccount({ id: connector.id, account: account.email ?? account.id }))}>{t("shell.connectors.setPrimary")}</MenuItem>
            )}
            <MenuItem onSelect={() => setRemoving({ connector, account })}>{t("shell.connectors.removeAccount")}</MenuItem>
          </DropdownMenu>
        </row>
      </SettingsRow>
    );
  };

  const accountGroup = (connector: NativeIntegration) => {
    const provider = PROVIDER_NAMES[connector.provider];
    const key = `${connector.provider}:add`;
    const adding = pending.has(key);
    const note = errors[key] ?? (adding ? signInNote(provider) : null);
    return (
      <SettingsCard key={connector.provider}>
        <text role="heading" w="full" {...s.settingsCardTitle}>
          {t("shell.connectors.accountsLabel", { connector: provider })}
        </text>
        {connector.accounts!.map((account) => accountRow(connector, account))}
        <SettingsRow stacked align="start">
          <Button id={`settings-connector-add-${connector.provider}`} size="sm" icon={Icons.stella.Plus} busy={adding} onPress={() => void change(key, provider, true, (api) => api.addAccount({ id: connector.id }))}>
            {t("shell.connectors.addAccount")}
          </Button>
          {note ? (
            <text w="full" {...s.settingsRowSublabel} {...(errors[key] ? s.settingsCardDescError : null)} mt={0} role={errors[key] ? "alert" : "status"}>
              {note}
            </text>
          ) : null}
        </SettingsRow>
      </SettingsCard>
    );
  };

  const connectorsUsing = ({ connector }: AccountAction) => {
    const names = connectors.filter((entry) => entry.provider === connector.provider && entry.enabled).map((entry) => entry.name);
    return names.length ? new Intl.ListFormat(locale, { type: "conjunction" }).format(names) : PROVIDER_NAMES[connector.provider];
  };

  return (
    <SettingsTabContent>
      <SettingsTabHeader titleKey={TITLE_KEY} cardKey={TITLE_KEY} />
      <SettingsCard>
        <box w="full" mb={12}>
          <TextField
            id="settings-connectors-search"
            icon={Icons.stella.Search}
            value={query}
            placeholder={t("shell.connectors.searchLabel")}
            label={t("shell.connectors.searchLabel")}
            hideLabel
            disabled={phase !== "ready" || connectors.length === 0}
            onValueChange={setQuery}
          />
        </box>
        {phase === "loading" ? (
          <SettingsCardDesc role="status">{t("shell.connectors.loading")}</SettingsCardDesc>
        ) : phase === "error" ? (
          <SettingsRow>
            <SettingsCardDesc error mt={0} mb={0}>{t("settings.approvalRules.errors.load")}</SettingsCardDesc>
            <row {...s.settingsRowControl}>
              <Button size="sm" onPress={() => void load()}>
                {t("common.tryAgain")}
              </Button>
            </row>
          </SettingsRow>
        ) : connectors.length === 0 ? (
          <SettingsCardDesc>{t("shell.connectors.empty")}</SettingsCardDesc>
        ) : visible.length === 0 ? (
          <SettingsCardDesc role="status">{t("shell.connectors.noMatches")}</SettingsCardDesc>
        ) : (
          visible.map(connectorRow)
        )}
      </SettingsCard>
      {accountGroups.map(accountGroup)}
      <ConfirmDialog
        id="settings-connector-account-remove"
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={removing ? t("shell.connectors.removeAccountTitle", { account: accountName(removing.account) }) : ""}
        body={removing ? t("shell.connectors.removeAccountBody", { connector: connectorsUsing(removing) }) : undefined}
        confirmLabel={t("shell.connectors.removeAccount")}
        onConfirm={() =>
          removing
            ? change(`${removing.connector.provider}:${removing.account.id}`, accountName(removing.account), false, (api) => api.removeAccount({ id: removing.connector.id, account: removing.account.email ?? removing.account.id }))
            : undefined
        }
      />
    </SettingsTabContent>
  );
}