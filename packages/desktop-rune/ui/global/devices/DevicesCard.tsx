import { SettingsCard, SettingsCardHeader, SettingsRow } from "../../settings/parts";
import { Button, DropdownMenu, IconButton, Icons, MenuItem, Dialog, DialogDescription, DialogHeader, DialogTitle, Icon, Switch } from "../../kit";
import { useSelfHost } from "../self-host/self-host.styles";
import { useSettings } from "../../settings/settings.styles";
import { SettingsCardTitle } from "../../settings/settings-card-targets";
import { useState } from "react";
import { useNavigate } from "../../app/route-store";
import type { P2pComputer, P2pDevice } from "@stella/contracts/p2p";
import { getCachedRelativeTimeFormat } from "@/app/usage/format";
import { useLocale, useT, useTPlural } from "@/shared/i18n";
import { localizeP2pError } from "@stella/contracts/p2p-errors";
import { settingsDialog } from "@/shell/settings-dialog-store";
import { useChatStorageMode } from "@/features/chat/services/chat-storage-preference";
import { EnterCodeDialog } from "./EnterCodeDialog";
import { PairDeviceDialog } from "./PairDeviceDialog";
import { isPhone, p2p, useDevices, useLocalNetwork } from "./use-devices";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

const RELATIVE_TIME_OPTS: Intl.RelativeTimeFormatOptions = { numeric: "auto" };

const ago = (at: number, locale: string) => {
  const elapsed = Date.now() - at;
  const format = getCachedRelativeTimeFormat(locale, "devices:ago", RELATIVE_TIME_OPTS);
  for (const [unit, ms] of UNITS) if (elapsed >= ms) return format.format(-Math.floor(elapsed / ms), unit);
  return format.format(0, "minute");
};

type Pending = { kind: "unpair"; device: P2pDevice } | { kind: "forget"; computer: P2pComputer };

/** Phones and computers connected to this one directly, and the computers this one uses. */
export function DevicesCard() {
  const s = useSelfHost();
  const sSettings = useSettings();
  const t = useT();
  const tPlural = useTPlural();
  const locale = useLocale();
  const navigate = useNavigate();
  const storage = useChatStorageMode();
  const { devices, computers } = useDevices();
  const localNetwork = useLocalNetwork();
  const [dialog, setDialog] = useState<"pair" | "enter" | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  /** Why the last unpair or forget didn't happen: the row stays, and so does the dialog. */
  const [failure, setFailure] = useState<string | null>(null);

  if (!p2p()) return null;

  const openChat = (conversationId: string | null) => {
    if (!conversationId) return;
    settingsDialog.close();
    void navigate({ to: "/chat", search: { c: conversationId } });
  };

  const openComputer = async (computer: P2pComputer) => openChat(await p2p()!.conversationFor(computer.id));

  const deviceStatus = (device: P2pDevice) =>
    device.connected
      ? t("devices.status.connected")
      : device.lastSeenAt
        ? t("devices.status.lastSeen", { time: ago(device.lastSeenAt, locale) })
        : t("devices.status.notYet");

  const computerStatus = (computer: P2pComputer) => {
    if (computer.update && computer.link.state === "online") {
      return t(computer.update === "computer" ? "devices.status.updateComputer" : "devices.status.updateDevice");
    }
    switch (computer.link.state) {
      case "online":
        return computer.link.path?.kind === "relay" ? t("devices.status.onlineRelay") : t("devices.status.online");
      case "offline":
        return t("devices.status.offline");
      case "revoked":
      case "not_paired":
        return t("devices.status.unpaired");
      default:
        return t("devices.status.connecting");
    }
  };

  const ask = (next: Pending | null) => {
    setFailure(null);
    setPending(next);
  };

  // Closes only once it's done for good (saved on this computer); a failure stays on screen.
  const confirm = async () => {
    if (!pending) return;
    const api = p2p()!;
    setBusy(true);
    setFailure(null);
    try {
      if (pending.kind === "unpair") await api.revokeDevice(pending.device.id);
      else await api.forgetComputer(pending.computer.id);
      setPending(null);
    } catch (error) {
      setFailure(localizeP2pError(error, { t, tPlural }));
    } finally {
      setBusy(false);
    }
  };

  const more = (id: string, name: string, item: { label: string; onSelect: () => void }) => (
    <DropdownMenu
      id={`devices-more:${id}`}
      open={menu === id}
      onOpenChange={(open) => setMenu(open ? id : null)}
      align="end"
      trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} size="sm" label={t("devices.more", { name })} expanded={trigger.open} onPress={trigger.toggle} />}
    >
      <MenuItem onSelect={item.onSelect}>{item.label}</MenuItem>
    </DropdownMenu>
  );

  return (
    <SettingsCard>
      <SettingsCardHeader>
        <SettingsCardTitle titleKey="devices.title" />
        <Button size="sm" onPress={() => setDialog("pair")}>{t("selfHost.device.title")}</Button>
      </SettingsCardHeader>
      <col role="list">
        {devices.map((device) => {
          const deviceIcon = isPhone(device.platform) ? Icons.stella.Smartphone : Icons.stella.Monitor;
          return (
            <row {...s.serverListRow} key={device.id} role="listitem">
              <row {...s.serverListMain} {...s.serverListMainDisabled}>
                <Icon icon={deviceIcon} size={18} color={s.serverListIcon.color} />
                <col {...s.serverListCopy}>
                  <text {...s.serverListName}>{device.name}</text>
                  <text {...s.serverListHost}>{deviceStatus(device)}</text>
                </col>
              </row>
              {more(device.id, device.name, { label: t("devices.unpair"), onSelect: () => ask({ kind: "unpair", device }) })}
            </row>
          );
        })}
        {computers.map((computer) => {
          const deviceIcon = isPhone(computer.platform) ? Icons.stella.Smartphone : Icons.stella.Monitor;
          const canOpen = storage === "local" && computer.link.state !== "revoked" && computer.link.state !== "not_paired";
          return (
            <row {...s.serverListRow} key={computer.id} role="listitem">
              <row role="button" focusable={canOpen} {...s.serverListMain} disabled={!canOpen} onPress={canOpen ? () => void openComputer(computer) : undefined} {...(canOpen ? null : s.serverListMainDisabled)}>
                <Icon icon={deviceIcon} size={18} color={s.serverListIcon.color} />
                <col {...s.serverListCopy}>
                  <text {...s.serverListName} {...(canOpen ? s.serverListNameHover : null)}>
                    {t("devices.computerChat", { name: computer.name })}
                  </text>
                  <text {...s.serverListHost}>{computerStatus(computer)}</text>
                </col>
              </row>
              {more(computer.id, computer.name, { label: t("devices.forget"), onSelect: () => ask({ kind: "forget", computer }) })}
            </row>
          );
        })}
        <row pt={6} pb={16} role="listitem">
          <Button id="devices-use-another" size="sm" icon={Icons.stella.Plus} onPress={() => setDialog("enter")}>
            {t("devices.enter.title")}
          </Button>
        </row>
      </col>
      <SettingsRow>
        <col {...sSettings.settingsRowInfo}>
          <text w="full" {...sSettings.settingsRowLabel}>
            {t("devices.local.label")}
          </text>
          <text w="full" {...sSettings.settingsRowSublabel}>
            {t("devices.local.description")}
          </text>
        </col>
        <row {...sSettings.settingsRowControl}>
          <Switch id="devices-local-network" checked={localNetwork} onCheckedChange={(on: boolean) => void p2p()!.setLocalNetwork(on)} label={t("devices.local.label")} hideLabel />
        </row>
      </SettingsRow>

      {dialog === "pair" ? <PairDeviceDialog onClose={() => setDialog(null)} /> : null}
      {dialog === "enter" ? (
        <EnterCodeDialog
          onClose={() => setDialog(null)}
          onPaired={(conversationId) => {
            setDialog(null);
            if (storage === "local") openChat(conversationId);
          }}
        />
      ) : null}

      <Dialog id="devices-card" open={pending !== null} onOpenChange={(open) => {
          if (!open && !busy) ask(null);
        }} fit>
          <DialogHeader>
            <DialogTitle>
              {pending?.kind === "unpair"
                ? t("devices.unpairTitle", { name: pending.device.name })
                : pending?.kind === "forget"
                  ? t("devices.forgetTitle", { name: pending.computer.name })
                  : null}
            </DialogTitle>
          </DialogHeader>
          <DialogDescription>{pending?.kind === "unpair" ? t("devices.unpairBody") : t("devices.forgetBody")}</DialogDescription>
          {failure ? (
            <text w="full" px={24} mt={12} {...s.selfHostDialogError} role="alert">
              {failure}
            </text>
          ) : null}
          <row {...sSettings.settingsConfirmActions}>
            <Button size="lg" onPress={() => ask(null)} disabled={busy}>{t("common.cancel")}</Button>
            <Button variant="destructive" size="lg" onPress={() => void confirm()} disabled={busy}>{pending?.kind === "unpair" ? t("devices.unpair") : t("devices.forget")}</Button>
          </row>
      </Dialog>
    </SettingsCard>
  );
}
