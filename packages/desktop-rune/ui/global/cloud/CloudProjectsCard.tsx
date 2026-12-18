import { SettingsCard, SettingsRow } from "../../settings/parts";
import { Button, showToast, TextField } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { useCallback, useState } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { translateNow, useT } from "@/shared/i18n";
import { CloudBoundary } from "@/features/cloud/CloudBoundary";
import {
  createCloudProject,
  finishGithubConnect,
  startGithubInstall,
  useCloudProjects,
  useGithubConnections,
} from "@/features/cloud/cloud-projects-api";

const PROVIDER_LABEL_KEY: Record<string, string> = {
  github: "settings.cloudProjects.providers.github",
  stella: "settings.cloudProjects.providers.stella",
};

const PROJECT_STATUS_KEY: Record<string, string> = {
  active: "settings.cloudProjects.status.active",
};

const projectErrorText = (error: unknown): string =>
  error instanceof Error && error.message
    ? error.message
    : translateNow("settings.cloudProjects.errors.generic");

function CloudProjectsCardImpl() {
  const s = useSettings();
  const t = useT();
  const projects = useCloudProjects();
  const github = useGithubConnections();
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [connectCode, setConnectCode] = useState("");
  const [awaitingCode, setAwaitingCode] = useState(false);
  const connections = github?.connections ?? [];

  const handleConnect = useCallback(async () => {
    setBusy(true);
    try {
      const { installUrl } = await startGithubInstall();
      window.open(installUrl, "_blank", "noopener");
      setAwaitingCode(true);
    } catch (error) {
      showToast({ title: projectErrorText(error), variant: "error" });
    } finally {
      setBusy(false);
    }
  }, []);

  const handleFinishConnect = useCallback(async () => {
    const code = connectCode.trim();
    if (!code) return;
    setBusy(true);
    try {
      const result = await finishGithubConnect(code);
      if (!result.ok) {
        showToast({
          title: result.reason ?? t("settings.cloudProjects.errors.codeRejected"),
          variant: "error",
        });
        return;
      }
      setConnectCode("");
      setAwaitingCode(false);
      showToast({
        title: t("settings.cloudProjects.connectedToast", { account: result.accountLogin }),
        variant: "success",
      });
    } catch (error) {
      showToast({ title: projectErrorText(error), variant: "error" });
    } finally {
      setBusy(false);
    }
  }, [connectCode, t]);

  const handleCreate = useCallback(async () => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    setBusy(true);
    try {
      const remote = remoteUrl.trim();
      await createCloudProject({
        name: trimmedName,
        ...(remote ? { remoteUrl: remote } : {}),
      });
      setName("");
      setRemoteUrl("");
    } catch (error) {
      showToast({ title: projectErrorText(error), variant: "error" });
    } finally {
      setBusy(false);
    }
  }, [name, remoteUrl]);

  return (
    <SettingsCard>
      <text role="heading" {...s.settingsCardTitle}>{t("settings.cloudProjects.title")}</text>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>{t("settings.cloudProjects.providers.github")}</text>
          <text w="full" {...s.settingsRowSublabel}>
            {connections.length
              ? t("settings.cloudProjects.connectedAs", {
                  accounts: connections
                    .map((connection) => connection.accountLogin)
                    .join(", "),
                })
              : github && !github.appConfigured
                ? t("settings.cloudProjects.notConfigured")
                : t("settings.cloudProjects.connectHint")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" onPress={() => void handleConnect()} disabled={busy || github?.appConfigured === false}>{connections.length ? t("settings.cloudProjects.manage") : t("settings.cloudProjects.connect")}</Button>
        </row>
      </SettingsRow>
      {awaitingCode ? (
        <SettingsRow>
          <col {...s.settingsRowInfo} grow={1} shrink minW={0}>
            <text w="full" {...s.settingsRowSublabel}>
              {t("settings.cloudProjects.enterCode")}
            </text>
            <TextField id="cloud-projects-connect-code" code value={connectCode} onValueChange={setConnectCode} placeholder="XXXX-XXXX-XXXX" label={t("settings.cloudProjects.connectCode")} hideLabel spellcheck={false} />
          </col>
          <row {...s.settingsRowControl}>
            <Button size="sm" onPress={() => void handleFinishConnect()} disabled={busy || !connectCode.trim()}>{t("settings.cloudProjects.finish")}
            </Button>
          </row>
        </SettingsRow>
      ) : null}
      {(projects ?? []).map((project) => (
        <SettingsRow key={project.projectId}>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>{project.name}</text>
            <text w="full" {...s.settingsRowSublabel}>
              {`${PROVIDER_LABEL_KEY[project.provider] ? t(PROVIDER_LABEL_KEY[project.provider]) : project.provider} · ${project.remoteUrl ?? `project:${project.slug}`}`}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <text {...s.settingsRowSublabel}>{PROJECT_STATUS_KEY[project.status] ? t(PROJECT_STATUS_KEY[project.status]) : project.status}</text>
          </row>
        </SettingsRow>
      ))}
      <SettingsRow>
        <col {...s.settingsRowInfo} grow={1} shrink minW={0}>
          <text w="full" {...s.settingsRowSublabel}>
            {t("settings.cloudProjects.newProject")}
          </text>
          <TextField id="cloud-projects-name" value={name} onValueChange={setName} placeholder={t("settings.cloudProjects.projectName")} label={t("settings.cloudProjects.projectName")} hideLabel spellcheck={false} autocorrect={false} />
          <TextField id="cloud-projects-remote" value={remoteUrl} onValueChange={setRemoteUrl} onSubmit={() => { if (name.trim() && !busy) void handleCreate(); }} placeholder={t("settings.cloudProjects.repoUrlPlaceholder")} label={t("settings.cloudProjects.repoUrl")} hideLabel inputMode="url" spellcheck={false} />
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" onPress={() => void handleCreate()} disabled={busy || !name.trim()}>{t("settings.cloudProjects.add")}
          </Button>
        </row>
      </SettingsRow>
    </SettingsCard>
  );
}

export function CloudProjectsCard() {
  const { isAuthenticated } = useAuthState();
  if (!isAuthenticated) return null;
  return (
    <CloudBoundary>
      <CloudProjectsCardImpl />
    </CloudBoundary>
  );
}
