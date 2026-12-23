import { SettingsCard, SettingsCardHeader } from "../../settings/parts";
import { Button, IconButton, Icons, showToast, Dialog, DialogDescription, DialogHeader, DialogTitle, Icon } from "../../kit";
import { useSelfHost } from "./self-host.styles";
import { useSettings } from "../../settings/settings.styles";
import { SettingsCardTitle } from "../../settings/settings-card-targets";
import { useCallback, useEffect, useState } from "react";
import type { DesktopServerEntry } from "@stella/contracts/desktop/self-host";
import { useT } from "@/shared/i18n";
import { selfHostDialogs, useDesktopServerState } from "@/global/self-host/self-host-store";

const hostOf = (origin: string | null) => {
  if (!origin) return "";
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

type Pending = { kind: "switch" | "remove"; entry: DesktopServerEntry };

export function ServerSettingsCard() {
  const sSelfHost = useSelfHost();
  const sSettings = useSettings();
  const t = useT();
  const state = useDesktopServerState();
  const [servers, setServers] = useState<DesktopServerEntry[] | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const api = window.desktop?.selfHost;
    if (!api?.listServers) return;
    try {
      setServers(await api.listServers());
    } catch {
      setServers(null);
    }
  }, []);

  useEffect(() => {
    if (state?.canSwitch) void refresh();
  }, [refresh, state?.canSwitch]);

  if (!state || (!state.canSwitch && !state.selfHosted)) return null;

  const nameOf = (entry: DesktopServerEntry) =>
    entry.kind === "hosted" ? t("selfHost.settings.hostedName") : entry.name;

  const fallbackEntry: DesktopServerEntry = state.selfHosted
    ? {
        id: state.serverId ?? "current",
        kind: "self-hosted",
        name: state.name ?? hostOf(state.backendUrl),
        origin: state.backendUrl,
        active: true,
        signedIn: true,
      }
    : { id: "hosted", kind: "hosted", name: "Stella", origin: null, active: true, signedIn: true };
  const list = state.canSwitch && servers ? servers : [fallbackEntry];

  const confirm = async () => {
    if (!pending) return;
    const api = window.desktop?.selfHost;
    if (!api) return;
    const { kind, entry } = pending;
    setBusy(true);
    if (kind === "remove") {
      await api.removeServer(entry.id).catch(() => undefined);
      setBusy(false);
      setPending(null);
      void refresh();
      return;
    }
    const result = await api.switchServer(entry.id);
    if (result.ok) {
      if (!result.relaunching) {
        setBusy(false);
        setPending(null);
      }
      return;
    }
    setBusy(false);
    setPending(null);
    if (result.reason === "needs_pairing") {
      selfHostDialogs.openConnect(null, result.error);
      return;
    }
    showToast({
      title: t("selfHost.settings.switchFailed"),
      description: result.error,
      variant: "error",
    });
  };

  return (
    <SettingsCard>
      <SettingsCardHeader>
        <SettingsCardTitle titleKey="selfHost.settings.title" />
        {state.selfHosted ? (
          <Button size="sm" onPress={() => selfHostDialogs.openDevice()}>{t("selfHost.settings.connectDevice")}</Button>
        ) : null}
      </SettingsCardHeader>
      <col role="list">
        {list.map((entry) => {
          const serverIcon = entry.kind === "hosted" ? Icons.stella.CloudIcon : Icons.stella.Monitor;
          const off = busy || entry.active || !state.canSwitch;
          return (
            <row {...sSelfHost.serverListRow} key={entry.id} role="listitem">
              <row role="button" focusable={!off} {...sSelfHost.serverListMain} selected={entry.active} disabled={off} onPress={off ? undefined : () => setPending({ kind: "switch", entry })} {...(off ? sSelfHost.serverListMainDisabled : null)}>
                <Icon icon={serverIcon} size={18} color={sSelfHost.serverListIcon.color} />
                <col {...sSelfHost.serverListCopy}>
                  <text {...sSelfHost.serverListName} {...(busy || entry.active || !state.canSwitch ? null : sSelfHost.serverListNameHover)}>{nameOf(entry)}</text>
                  <text {...sSelfHost.serverListHost}>
                    {entry.kind === "hosted"
                      ? t("selfHost.settings.hostedSub")
                      : t("selfHost.settings.selfHostedSub", { host: hostOf(entry.origin) })}
                  </text>
                </col>
                {entry.active ? <box {...sSelfHost.serverListDot} /> : null}
              </row>
              {entry.kind === "self-hosted" && !entry.active && state.canSwitch ? (
                <IconButton icon={Icons.stella.Trash2} size="sm" label={t("selfHost.settings.removeA11y", { name: nameOf(entry) })} disabled={busy} onPress={() => setPending({ kind: "remove", entry })} />
              ) : null}
            </row>
          );
        })}
        {state.canSwitch ? (
          <row pt={6} pb={8} role="listitem">
            <Button size="sm" icon={Icons.stella.Plus} disabled={busy} onPress={() => selfHostDialogs.openConnect()}>
              {t("selfHost.settings.addServer")}
            </Button>
          </row>
        ) : null}
      </col>
      <Dialog id="server-settings-card" open={pending !== null} onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }} fit>
          <DialogHeader>
            <DialogTitle>
              {pending
                ? t(
                    pending.kind === "switch"
                      ? "selfHost.settings.switchTitle"
                      : "selfHost.settings.removeTitle",
                    { name: nameOf(pending.entry) },
                  )
                : null}
            </DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {pending?.kind === "remove"
              ? t("selfHost.settings.removeBody")
              : t("selfHost.settings.switchBody")}
          </DialogDescription>
          {pending?.kind === "switch" && pending.entry.kind === "hosted" ? (
            <DialogDescription>{t("selfHost.settings.switchMemory")}</DialogDescription>
          ) : null}
          <row {...sSettings.settingsConfirmActions}>
            <Button size="lg" onPress={() => setPending(null)} disabled={busy}>{t("common.cancel")}</Button>
            <Button variant={pending?.kind === "remove" ? "destructive" : "primary"} size="lg" onPress={() => void confirm()} disabled={busy}>
              {busy && pending?.kind === "switch"
                ? t("selfHost.settings.switching")
                : pending?.kind === "remove"
                  ? t("selfHost.settings.removeButton")
                  : t("selfHost.settings.switchButton")}
            </Button>
          </row>
      </Dialog>
    </SettingsCard>
  );
}
