import { isPaidBillingPlan, normalizeBillingPlan } from "@stella/contracts/billing-plans";
import { useEffect, type ReactNode } from "react";
import { useUiState } from "@/context/ui-state";
import { useChatStorageMode } from "@/features/chat/services/chat-storage-preference";
import { useWorkplace } from "@/features/execution-placement/use-workplace";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { isPhone, p2p, useChatComputer, useDevices } from "@/global/devices/use-devices";
import { openPhoneDialog } from "@/global/integrations/connect-action";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { platformCapabilities } from "@/platform/capabilities";
import { useT } from "@/shared/i18n";
import { settingsDialog } from "@/shell/settings-dialog-store";
import { useNavigate } from "../../app/route-store";
import { ButtonSpinner, Icon, Icons, type IconData } from "../../kit";
import { radius, useTokens } from "../../theme";
import { MENU_ROW_H, MenuHeading, MenuLine, MenuPageHeader, MenuRow, MenuText, SelectedDot, useMenuInk } from "./parts";

const MAX_ROWS = 8;

/** Where Stella works, shown beside "Devices" in the account menu. */
export function useWorkplaceLabel(): string | undefined {
  const t = useT();
  const { known, target, here, labelOf } = useWorkplace();
  if (!known) return undefined;
  if (target.mode === "cloud") return t("shell.executionTarget.cloud");
  return target.mode === "device" ? (labelOf(target.deviceId) ?? t("shell.executionTarget.computer")) : here.name;
}

function PlaceRow({ id, icon, name, note, selected, busy, about, onPress }: { id: string; icon: IconData; name: string; note?: string; selected: boolean; busy?: boolean; about?: string; onPress?: () => void }) {
  const t = useT();
  const { c } = useTokens();
  const said = about ?? note;
  return (
    <MenuRow
      id={id}
      name={name}
      label={said ? t("shell.executionTarget.deviceWithNote", { name, note: said }) : name}
      selected={selected}
      disabled={!onPress}
      leading={<Icon icon={icon} size={16} color={selected ? c.textStrong : c.textWeak} />}
      onPress={onPress}
      trailing={busy ? <ButtonSpinner size={14} color={c.textWeak} /> : note ? <MenuText size="sm" tone="weak">{note}</MenuText> : <SelectedDot on={selected} />}
    />
  );
}

function LoadingRow() {
  const { track } = useMenuInk();
  return (
    <row w="full" h={MENU_ROW_H} pl={40} align="center" shrink={false} a11yHidden>
      <box w={112} h={10} radius={radius.full} fill={track} />
    </row>
  );
}

function PlaceList({ rows, children }: { rows: number; children: ReactNode }) {
  const t = useT();
  return (
    <col id="devices-places" role="radiogroup" label={t("shell.devicesPage.worksOn")} w="full" shrink={false} maxH={rows > MAX_ROWS ? MENU_ROW_H * (MAX_ROWS + 0.5) : undefined} scrollY={rows > MAX_ROWS || undefined}>
      {children}
    </col>
  );
}

function SignInCloudRow({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <PlaceRow
      id="devices-cloud"
      icon={Icons.stella.CloudIcon}
      name={t("shell.executionTarget.cloud")}
      note={t("common.signIn")}
      selected={false}
      onPress={() => {
        onClose();
        openSignInDialogFrom("capability");
      }}
    />
  );
}

function AccountPlaces({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { hasConnectedAccount, target, awayNote, here, others, loadingRows, busy, choose, turnOn } = useWorkplace();
  const selfHosted = useSelfHostedServer();
  const billing = useBackendValue("billing.status", hasConnectedAccount ? {} : "skip");
  const needsPlan = hasConnectedAccount && !selfHosted && target.mode !== "cloud" && billing !== undefined && !isPaidBillingPlan(normalizeBillingPlan(billing.plan));

  const pressCloud = () => {
    if (needsPlan) {
      onClose();
      planUsageDialog.openPlans();
    } else if (!busy) {
      void choose({ mode: "cloud" });
    }
  };

  return (
    <>
      <PlaceList rows={2 + others.length + loadingRows}>
        <PlaceRow
          id="devices-here"
          icon={platformCapabilities.website ? Icons.stella.Globe : Icons.stella.Monitor}
          name={here.name}
          about={!platformCapabilities.website && here.name !== t("shell.executionTarget.thisComputer") ? t("shell.executionTarget.thisComputer") : undefined}
          selected={target.mode === "automatic"}
          busy={busy === "automatic"}
          onPress={() => {
            if (!busy && hasConnectedAccount) void choose({ mode: "automatic" });
          }}
        />
        {others.map((place) => {
          const { id, name, note, action } = place;
          const pressed = () => {
            if (busy) return;
            void (action === "turn-on" ? turnOn(place) : choose({ mode: "device", deviceId: id }));
          };
          return <PlaceRow key={id} id={`devices-computer-${id}`} icon={Icons.stella.Monitor} name={name} note={note} selected={target.mode === "device" && target.deviceId === id} busy={busy === id} onPress={action ? pressed : undefined} />;
        })}
        {Array.from({ length: loadingRows }, (_, index) => <LoadingRow key={index} />)}
        {hasConnectedAccount ? (
          <PlaceRow id="devices-cloud" icon={Icons.stella.CloudIcon} name={t("shell.executionTarget.cloud")} note={needsPlan ? t("shell.devicesPage.withPlan") : undefined} selected={target.mode === "cloud"} busy={busy === "cloud"} onPress={pressCloud} />
        ) : (
          <SignInCloudRow onClose={onClose} />
        )}
      </PlaceList>
      {awayNote ? (
        <col w="full" px={10} pt={4} role="status" shrink={false}>
          <MenuText size="xs" tone="weak">{awayNote}</MenuText>
        </col>
      ) : null}
    </>
  );
}

/** Chats kept on this computer run here or on a computer linked to this one. */
function PrivatePlaces({ onClose }: { onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const { state } = useUiState();
  const current = useChatComputer(state.conversationId);
  const { hasConnectedAccount } = useAuthSessionState();
  const linked = useDevices().computers.filter(({ platform, link }) => !isPhone(platform) && link.state !== "revoked" && link.state !== "not_paired");
  const open = async (computerId: string) => {
    const conversationId = await p2p()?.conversationFor(computerId);
    if (conversationId) void navigate({ to: "/chat", search: { c: conversationId } });
  };
  return (
    <PlaceList rows={2 + linked.length}>
      <PlaceRow id="devices-here" icon={Icons.stella.Monitor} name={t("shell.executionTarget.thisComputer")} selected={!current} onPress={() => current && void navigate({ to: "/chat", search: {} })} />
      {linked.map(({ id, name, link }) => (
        <PlaceRow key={id} id={`devices-computer-${id}`} icon={Icons.stella.Monitor} name={name} note={link.state === "offline" ? t("shell.executionTarget.blocker.offline") : undefined} selected={current?.id === id} onPress={() => current?.id !== id && void open(id)} />
      ))}
      {hasConnectedAccount ? null : <SignInCloudRow onClose={onClose} />}
    </PlaceList>
  );
}

export function DevicesPage({ onBack, onClose }: { onBack: () => void; onClose: () => void }) {
  const t = useT();
  const isPrivate = useChatStorageMode() === "local";
  const phones = useDevices().devices.filter((device) => isPhone(device.platform));

  useEffect(() => {
    void stella.engine.focus("account-menu-back").catch(() => undefined);
  }, []);

  return (
    <col id="devices-page" w="full" shrink={false}>
      <MenuPageHeader title={t("devices.title")} onBack={onBack} />
      <MenuHeading>{t("shell.devicesPage.worksOn")}</MenuHeading>
      {isPrivate ? <PrivatePlaces onClose={onClose} /> : <AccountPlaces onClose={onClose} />}
      {platformCapabilities.phoneAccess ? (
        <>
          <MenuLine />
          <MenuHeading>{t("shell.devicesPage.phone")}</MenuHeading>
          {phones.map(({ id, name }) => (
            <MenuRow
              key={id}
              id={`devices-phone-${id}`}
              icon={Icons.stella.Smartphone}
              name={name}
              onPress={() => {
                onClose();
                settingsDialog.openAt("account", "devices.title");
              }}
            />
          ))}
          <MenuRow
            id="devices-add-phone"
            icon={Icons.stella.Plus}
            name={t(phones.length > 0 ? "shell.devicesPage.addAnotherPhone" : "shell.devicesPage.addPhone")}
            onPress={() => {
              onClose();
              openPhoneDialog();
            }}
          />
        </>
      ) : null}
    </col>
  );
}