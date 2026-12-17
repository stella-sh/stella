import { useState } from "react";
import type { P2pComputer } from "@stella/contracts/p2p";
import { localizeP2pError } from "@stella/contracts/p2p-errors";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useT, useTPlural } from "@/shared/i18n";
import { phoneP2p } from "../../../js/p2p";
import { computerMode } from "../../computer/computer-mode";
import { phoneAlert, phoneSheet } from "../ask";
import type { GlyphName } from "../icons";
import { errorText, tapLight } from "../kit";
import {
  enableAccountComputer,
  useAccountComputers,
  useDestinationActions,
  usePairedComputers,
  usePhoneDestination,
  type AccountComputer,
  type AccountComputerStatus,
} from "./destination";

// Every place Stella can work, for the Devices page and the Chat settings switcher. It reads one
// authority (destination.ts): the account's own placement (Automatic, Cloud, or one of the
// account's computers from `devices.list`) and, apart from it, the computers this phone paired
// with over the private device link. Paired computers come from the link's store without starting it.

export type Workplace = {
  id: string;
  /** A computer paired over the device link: its own chats, no account. */
  paired: boolean;
  name: string;
  mark: GlyphName;
  /** The native menu's SF Symbol. */
  symbol: string;
  status?: string;
  ok: boolean;
  selected: boolean;
  busy: boolean;
  press: () => void;
  /** Asks a computer that doesn't take this account's work yet to take it. */
  enable?: () => void;
  forget?: () => void;
};

const gone = (computer: P2pComputer) => computer.link.state === "revoked" || computer.link.state === "not_paired";

const STATUS_KEYS: Record<AccountComputerStatus, string> = {
  online: "mobile.settings.computer.statusOnline",
  offline: "mobile.settings.computer.statusOffline",
  updating: "shell.appSource.updating",
  reconnecting: "mobile.desktop.reconnecting",
  notEnabled: "mobile.settings.computer.statusNotEnabled",
  asking: "mobile.settings.computer.statusAwaitingConsent",
  declined: "mobile.settings.computer.statusDeclined",
  notReady: "mobile.settings.computer.statusNotReady",
};

export function useWorkplaces() {
  const tPlural = useTPlural();
  const t = useT();
  const destination = usePhoneDestination();
  const { chooseAccount, choosePaired } = useDestinationActions();
  const paired = usePairedComputers();
  // The account's placement is offered whenever the phone is signed in, even while it uses a
  // paired computer (choosing one leaves it).
  const hasAccount = useAuthSessionState().hasConnectedAccount;
  const accountTarget = destination.kind === "account" ? destination.target : null;
  const accountComputers = useAccountComputers(hasAccount) ?? [];
  const [busy, setBusy] = useState<string | null>(null);

  const unnamed = (id: string) => t("mobile.settings.paired.unnamedComputer", { id: id.slice(0, 4).toUpperCase() });
  const nameOf = (label: string | undefined, id: string) => label?.trim().replace(/\.local$/i, "") || unnamed(id);
  const pairedStatus = (computer: P2pComputer) => {
    if (busy === computer.id) return t("mobile.settings.computer.connecting");
    if (computer.update && computer.link.state === "online") {
      return t(computer.update === "computer" ? "devices.status.updateComputer" : "devices.status.updateDevice");
    }
    switch (computer.link.state) {
      case "online":
        return t("mobile.settings.computer.statusOnline");
      case "offline":
        return t("mobile.settings.computer.statusOffline");
      case "revoked":
      case "not_paired":
        return t("devices.status.unpaired");
      default:
        return t("mobile.settings.computer.connecting");
    }
  };
  const accountStatus = (computer: AccountComputer) => (busy === computer.deviceId ? t("mobile.settings.computer.enabling") : t(STATUS_KEYS[computer.status]));

  const run = (id: string, title: string, work: () => Promise<unknown>) => {
    tapLight();
    setBusy(id);
    void work()
      .catch((error: unknown) => phoneAlert(title, errorText(error), "OK"))
      .finally(() => setBusy(null));
  };

  const automaticLabel = t("mobile.settings.computer.automatic");
  const cloudLabel = t("mobile.settings.computer.cloud");
  const connectFailed = t("mobile.settings.computer.connectFailedTitle");

  const pickAccountComputer = (computer: AccountComputer) => {
    const name = nameOf(computer.label, computer.deviceId);
    if (computer.selectable) {
      if (accountTarget?.mode === "device" && accountTarget.deviceId === computer.deviceId) return;
      run(computer.deviceId, connectFailed, () => chooseAccount({ mode: "device", deviceId: computer.deviceId }, computer.label));
      return;
    }
    if (!computer.canEnable) {
      void phoneAlert(name, accountStatus(computer), t("mobile.common.done"));
      return;
    }
    void phoneSheet({
      title: name,
      message: accountStatus(computer),
      actions: [{ id: "enable", label: t("mobile.settings.computer.enable") }],
      cancel: t("mobile.common.cancel"),
      alert: true,
    }).then((picked) => {
      if (picked !== "enable") return;
      run(computer.deviceId, t("mobile.settings.computer.enableFailedTitle"), () => enableAccountComputer(computer.deviceId));
    });
  };

  const pickPaired = (computer: P2pComputer) => {
    if (destination.kind === "paired" && destination.computerId === computer.id) return;
    if (gone(computer)) {
      void phoneAlert(nameOf(computer.name, computer.id), pairedStatus(computer), t("mobile.common.done"));
      return;
    }
    run(computer.id, connectFailed, () => choosePaired(computer));
  };

  const forget = async (computer: P2pComputer) => {
    const picked = await phoneSheet({
      title: t("devices.forgetTitle", { name: nameOf(computer.name, computer.id) }),
      message: t("devices.forgetBody"),
      actions: [{ id: "forget", label: t("devices.forget") }],
      destructive: "forget",
      cancel: t("mobile.common.cancel"),
      alert: true,
    });
    if (picked !== "forget") return;
    try {
      await phoneP2p.forgetComputer(computer.id);
      if (computerMode.current() === computer.id) await computerMode.leave();
    } catch (error) {
      void phoneAlert(t("devices.forget"), localizeP2pError(error, { t, tPlural }), t("common.gotIt"));
    }
  };

  const places: Workplace[] = [];
  if (hasAccount) {
    const fixed = (mode: "automatic" | "cloud", name: string, mark: GlyphName): Workplace => ({
      id: mode,
      paired: false,
      name,
      mark,
      symbol: mark,
      ok: true,
      selected: accountTarget?.mode === mode,
      busy: busy === mode,
      press: () => run(mode, connectFailed, () => chooseAccount({ mode })),
    });
    places.push(
      fixed("automatic", automaticLabel, "sparkles"),
      fixed("cloud", cloudLabel, "cloud"),
      ...accountComputers.map((computer): Workplace => ({
        id: `device:${computer.deviceId}`,
        paired: false,
        name: nameOf(computer.label, computer.deviceId),
        mark: "desktop",
        symbol: "desktopcomputer",
        status: accountStatus(computer),
        ok: computer.status === "online",
        selected: accountTarget?.mode === "device" && accountTarget.deviceId === computer.deviceId,
        busy: busy === computer.deviceId,
        press: () => pickAccountComputer(computer),
        ...(computer.canEnable ? { enable: () => run(computer.deviceId, t("mobile.settings.computer.enableFailedTitle"), () => enableAccountComputer(computer.deviceId)) } : {}),
      })),
    );
  }
  places.push(
    ...paired.map((computer): Workplace => ({
      id: `paired:${computer.id}`,
      paired: true,
      name: nameOf(computer.name, computer.id),
      mark: "laptop",
      symbol: "laptopcomputer.and.iphone",
      status: pairedStatus(computer),
      ok: computer.link.state === "online" && !computer.update,
      selected: destination.kind === "paired" && destination.computerId === computer.id,
      busy: busy === computer.id,
      press: () => pickPaired(computer),
      forget: () => void forget(computer),
    })),
  );

  // The face says where the next send goes.
  let title = cloudLabel;
  let detail: string | undefined;
  let tone: "muted" | "ok" | "warning" = "muted";
  let mark: GlyphName = "cloud";
  if (destination.kind === "paired") {
    const computer = paired.find((entry) => entry.id === destination.computerId);
    title = computer ? nameOf(computer.name, computer.id) : unnamed(destination.computerId);
    detail = computer ? pairedStatus(computer) : t("mobile.settings.computer.connecting");
    tone = computer?.link.state === "online" && !computer.update ? "ok" : "warning";
    mark = "laptop";
  } else if (accountTarget?.mode === "automatic") {
    title = automaticLabel;
    mark = "sparkles";
  } else if (accountTarget?.mode === "device") {
    const computer = accountComputers.find((entry) => entry.deviceId === accountTarget.deviceId);
    title = nameOf(computer?.label, accountTarget.deviceId);
    detail = computer ? accountStatus(computer) : t("mobile.settings.computer.statusOffline");
    tone = computer?.status === "online" ? "ok" : "warning";
    mark = "desktop";
  } else if (destination.kind === "none") {
    title = t("mobile.p2p.title");
    mark = "laptop";
  }

  return { places, busy: busy !== null, hasAccount, face: { title, detail, tone, mark } };
}

/** Where Stella works, shown beside "Devices" in the Account drawer. */
export function useWorkplaceLabel(): string | undefined {
  const { face } = useWorkplaces();
  return usePhoneDestination().kind === "none" ? undefined : face.title;
}
