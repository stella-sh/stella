import { SettingsCard, SettingsRow } from "../../settings/parts";
import { useSettings } from "../../settings/settings.styles";
import { CloudProjectsCard } from "./CloudProjectsCard";
import { CloudBrowserDataCard } from "./CloudBrowserDataCard";
import { CloudBoundary } from "@/features/cloud/CloudBoundary";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useT } from "@/shared/i18n";

const unavailable = (labelKey: string) => <Unavailable labelKey={labelKey} />;

function Unavailable({ labelKey }: { labelKey: string }) {
  const s = useSettings();
  const t = useT();
  return (
  <SettingsCard role="alert">
    <text role="heading" {...s.settingsCardTitle}>{t(labelKey)}</text>
    <SettingsRow>
      <text {...s.settingsRowSublabel}>
        {t("settings.cloudProjects.controlUnavailable")}
      </text>
    </SettingsRow>
  </SettingsCard>
  );
}

function AccountScopedCloudCards() {
  return (
    <>
      <CloudBoundary fallback={unavailable("settings.cloudProjects.title")}>
        <CloudProjectsCard />
      </CloudBoundary>
      <CloudBoundary fallback={unavailable("cloudBrowser.settings.title")}>
        <CloudBrowserDataCard />
      </CloudBoundary>
    </>
  );
}

export function CloudAccountCards() {
  const { isCloudConversationReady, accountScope } =
    useCloudConversationSession();
  if (!isCloudConversationReady) return null;
  return <AccountScopedCloudCards key={accountScope} />;
}
