import { SettingsCard, SettingsRow } from "../../settings/parts";
import { Button, showToast, TextField } from "../../kit";
import { useSettings } from "../../settings/settings.styles";
import { useCallback, useState } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { CloudBoundary } from "@/features/cloud/CloudBoundary";
import {
  createCloudProject,
  finishGithubConnect,
  startGithubInstall,
  useCloudProjects,
  useGithubConnections,
} from "@/features/cloud/cloud-projects-api";

const PROVIDER_LABEL: Record<string, string> = {
  github: "GitHub",
  stella: "Stella-hosted",
};

const projectErrorText = (error: unknown): string =>
  error instanceof Error && error.message
    ? error.message
    : "That didn't work. Try again.";

function CloudProjectsCardImpl() {
  const s = useSettings();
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
          title: result.reason ?? "That connect code was not accepted.",
          variant: "error",
        });
        return;
      }
      setConnectCode("");
      setAwaitingCode(false);
      showToast({
        title: `GitHub connected as ${result.accountLogin}.`,
        variant: "success",
      });
    } catch (error) {
      showToast({ title: projectErrorText(error), variant: "error" });
    } finally {
      setBusy(false);
    }
  }, [connectCode]);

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
      <text role="heading" {...s.settingsCardTitle}>Cloud projects</text>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>GitHub</text>
          <text w="full" {...s.settingsRowSublabel}>
            {connections.length
              ? `Connected as ${connections
                  .map((connection) => connection.accountLogin)
                  .join(", ")}.`
              : github && !github.appConfigured
                ? "GitHub projects aren't configured on this deployment yet."
                : "Give cloud tasks access to your repositories."}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" onPress={() => void handleConnect()} disabled={busy || github?.appConfigured === false}>{connections.length ? "Manage" : "Connect"}</Button>
        </row>
      </SettingsRow>
      {awaitingCode ? (
        <SettingsRow>
          <col {...s.settingsRowInfo} grow={1} shrink minW={0}>
            <text w="full" {...s.settingsRowSublabel}>
              Enter the connect code GitHub showed you.
            </text>
            <TextField id="cloud-projects-connect-code" code value={connectCode} onValueChange={setConnectCode} placeholder="XXXX-XXXX-XXXX" label="Connect code" hideLabel spellcheck={false} />
          </col>
          <row {...s.settingsRowControl}>
            <Button size="sm" onPress={() => void handleFinishConnect()} disabled={busy || !connectCode.trim()}>Finish
            </Button>
          </row>
        </SettingsRow>
      ) : null}
      {(projects ?? []).map((project) => (
        <SettingsRow key={project.projectId}>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>{project.name}</text>
            <text w="full" {...s.settingsRowSublabel}>
              {`${PROVIDER_LABEL[project.provider] ?? project.provider} · ${project.remoteUrl ?? `project:${project.slug}`}`}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <text {...s.settingsRowSublabel}>{project.status}</text>
          </row>
        </SettingsRow>
      ))}
      <SettingsRow>
        <col {...s.settingsRowInfo} grow={1} shrink minW={0}>
          <text w="full" {...s.settingsRowSublabel}>
            New project
          </text>
          <TextField id="cloud-projects-name" value={name} onValueChange={setName} placeholder="Project name" label="Project name" hideLabel spellcheck={false} />
          <TextField id="cloud-projects-remote" value={remoteUrl} onValueChange={setRemoteUrl} onSubmit={() => { if (name.trim() && !busy) void handleCreate(); }} placeholder="GitHub repository URL (optional)" label="GitHub repository URL" hideLabel spellcheck={false} />
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" onPress={() => void handleCreate()} disabled={busy || !name.trim()}>Add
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
