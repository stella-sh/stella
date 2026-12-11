import { useState } from "react";
import type { P2pComputer } from "@stella/contracts/p2p";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useT } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { connectComputer } from "../../computer/ConnectComputer";
import { phoneAlert, phoneSheet } from "../ask";
import { glyph, type GlyphName } from "../icons";
import { phoneNav } from "../nav";
import { useRn } from "../kit";
import { errorText, openMenu, Switcher, tapLight, type MenuChoice } from "../kit";
import {
  enableAccountComputer,
  useAccountComputers,
  useDestinationActions,
  usePairedComputers,
  usePhoneDestination,
  type AccountComputer,
  type AccountComputerStatus,
} from "./destination";

// packages/mobile's chat-settings/PlaceSwitcher: "Where Stella works". It reads one authority
// (destination.ts): the account's own placement (Automatic, Cloud, or one of the account's
// computers from `devices.list`) and, apart from it, the computers this phone paired with over the
// private device link. Choosing Cloud really sets cloud placement, and the face shows where the
// next send goes. Paired computers come from the link's store without starting it, so opening the
// drawer never starts local-network discovery; pairing another one is the explicit last choice.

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

export function PlaceSwitcher() {
  const c = useRn();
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

  const choices: MenuChoice[] = [];
  if (hasAccount) {
    choices.push(
      {
        id: "automatic",
        label: automaticLabel,
        icon: "sparkles",
        selected: accountTarget?.mode === "automatic",
        run: () => run("automatic", connectFailed, () => chooseAccount({ mode: "automatic" })),
      },
      {
        id: "cloud",
        label: cloudLabel,
        icon: "cloud",
        selected: accountTarget?.mode === "cloud",
        run: () => run("cloud", connectFailed, () => chooseAccount({ mode: "cloud" })),
      },
      ...accountComputers.map((computer, index): MenuChoice => {
        const name = nameOf(computer.label, computer.deviceId);
        return {
          id: `device:${computer.deviceId}`,
          icon: "desktopcomputer",
          separatorBefore: index === 0,
          label: computer.status === "online" ? name : `${name} · ${accountStatus(computer)}`,
          selected: accountTarget?.mode === "device" && accountTarget.deviceId === computer.deviceId,
          run: () => pickAccountComputer(computer),
        };
      }),
    );
  }
  choices.push(
    ...paired.map((computer, index): MenuChoice => {
      const name = nameOf(computer.name, computer.id);
      return {
        id: `paired:${computer.id}`,
        icon: "laptopcomputer.and.iphone",
        separatorBefore: index === 0 && choices.length > 0,
        label: computer.link.state === "online" && !computer.update ? name : `${name} · ${pairedStatus(computer)}`,
        selected: destination.kind === "paired" && destination.computerId === computer.id,
        run: () => pickPaired(computer),
      };
    }),
    {
      id: "pair",
      label: t("mobile.p2p.title"),
      icon: "plus",
      separatorBefore: choices.length > 0,
      run: () => {
        phoneNav.closeDrawer();
        connectComputer.open();
      },
    },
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

  return (
    <Switcher
      id="phone-chat-settings-place"
      mark={<Icon icon={glyph(mark)} size={24} color={c.text} />}
      title={title}
      detail={detail}
      detailTone={tone}
      busy={busy !== null}
      label={`${t("mobile.settings.computer.sectionLabel")}: ${title}`}
      onPress={() => void openMenu("phone-chat-settings-place", choices, t("mobile.common.cancel"))}
    />
  );
}
