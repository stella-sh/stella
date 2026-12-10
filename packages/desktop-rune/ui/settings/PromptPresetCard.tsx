import { SettingsCard, SettingsCardDesc, SettingsRow, SettingsSelect } from "./parts";
import { Button, TextField, ConfirmDialog, DISABLED_OPACITY } from "../kit";
import { useSettings } from "./settings.styles";
import { usePromptPresetCard } from "./PromptPresetCard.styles";
import { SettingsCardTitle } from "./settings-card-targets";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { getSettingsErrorMessage } from "@/global/settings/tabs/shared";

const DEFAULT_PRESET_ID = "default";

const PROMPT_AGENTS = [
  { id: "orchestrator", labelKey: "settings.systemPrompt.agents.assistant" },
  { id: "general", labelKey: "settings.systemPrompt.agents.worker" },
] as const;

type PromptAgentId = (typeof PROMPT_AGENTS)[number]["id"];

type PresetSummary = { id: string; name: string; agentId: string };

type Status = { kind: "info" | "error"; message: string } | null;

export function PromptPresetCard() {
  const s = useSettings();
  const sPromptPresetCard = usePromptPresetCard();
  const t = useT();
  const [agentId, setAgentId] = useState<PromptAgentId>("orchestrator");
  const [presets, setPresets] = useState<PresetSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_PRESET_ID);
  const [editing, setEditing] = useState<{
    id?: string;
    name: string;
    content: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  const api = () => window.desktop?.system;

  const refresh = useCallback(
    async (nextAgentId: PromptAgentId) => {
      const systemApi = api();
      if (!systemApi?.listPromptPresets) return;
      try {
        const result = await systemApi.listPromptPresets(nextAgentId);
        setPresets(result.presets);
        setSelectedId(result.selectedId || DEFAULT_PRESET_ID);
      } catch (error) {
        setStatus({
          kind: "error",
          message: getSettingsErrorMessage(
            error,
            t("settings.systemPrompt.error"),
          ),
        });
      }
    },
    [t],
  );

  useEffect(() => {
    setEditing(null);
    setStatus(null);
    void refresh(agentId);
  }, [agentId, refresh]);

  const handleSelect = useCallback(
    async (nextId: string) => {
      const systemApi = api();
      if (!systemApi?.selectPromptPreset) return;
      const previous = selectedId;
      setSelectedId(nextId);
      setEditing(null);
      setStatus(null);
      setBusy(true);
      try {
        const result = await systemApi.selectPromptPreset(agentId, nextId);
        setSelectedId(result.selectedId || DEFAULT_PRESET_ID);
        if (!result.ok) {
          setStatus({
            kind: "error",
            message: t("settings.systemPrompt.error"),
          });
          await refresh(agentId);
        }
      } catch (error) {
        setSelectedId(previous);
        setStatus({
          kind: "error",
          message: getSettingsErrorMessage(
            error,
            t("settings.systemPrompt.error"),
          ),
        });
      } finally {
        setBusy(false);
      }
    },
    [agentId, refresh, selectedId, t],
  );

  const openEditor = useCallback(
    async (mode: "edit" | "duplicate" | "new") => {
      const systemApi = api();
      if (!systemApi?.readPromptPreset) return;
      setBusy(true);
      setStatus(null);
      try {
        const sourceId =
          mode === "edit" || mode === "duplicate"
            ? selectedId
            : DEFAULT_PRESET_ID;
        const source = await systemApi.readPromptPreset(agentId, sourceId);
        const content = source?.content ?? "";
        if (mode === "edit" && selectedId !== DEFAULT_PRESET_ID) {
          setEditing({
            id: selectedId,
            name: source?.name ?? selectedId,
            content,
          });
        } else {
          const base =
            mode === "duplicate" && source?.name
              ? source.name
              : t("settings.systemPrompt.newName");
          setEditing({ name: t("settings.systemPrompt.copyName", { name: base }).trim(), content });
        }
      } catch (error) {
        setStatus({
          kind: "error",
          message: getSettingsErrorMessage(
            error,
            t("settings.systemPrompt.error"),
          ),
        });
      } finally {
        setBusy(false);
      }
    },
    [agentId, selectedId, t],
  );

  const handleSave = useCallback(async () => {
    const systemApi = api();
    if (!systemApi?.savePromptPreset || !editing) return;
    setBusy(true);
    setStatus(null);
    try {
      const result = await systemApi.savePromptPreset({
        agentId,
        ...(editing.id ? { id: editing.id } : {}),
        name: editing.name,
        content: editing.content,
        select: true,
      });
      if (!result.ok) {
        setStatus({ kind: "error", message: result.error });
        return;
      }
      setEditing(null);
      await refresh(agentId);
      setStatus({ kind: "info", message: t("settings.systemPrompt.saved") });
    } catch (error) {
      setStatus({
        kind: "error",
        message: getSettingsErrorMessage(
          error,
          t("settings.systemPrompt.error"),
        ),
      });
    } finally {
      setBusy(false);
    }
  }, [agentId, editing, refresh, t]);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const handleDelete = useCallback(async () => {
    const systemApi = api();
    if (!systemApi?.deletePromptPreset || selectedId === DEFAULT_PRESET_ID) {
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      await systemApi.deletePromptPreset(agentId, selectedId);
      setEditing(null);
      await refresh(agentId);
      setStatus({ kind: "info", message: t("settings.systemPrompt.deleted") });
    } catch (error) {
      setStatus({
        kind: "error",
        message: getSettingsErrorMessage(
          error,
          t("settings.systemPrompt.error"),
        ),
      });
    } finally {
      setBusy(false);
    }
  }, [agentId, refresh, selectedId, t]);

  const usingDefault = selectedId === DEFAULT_PRESET_ID;

  return (
    <SettingsCard>
      <SettingsCardTitle titleKey="settings.systemPrompt.title" />
      <SettingsCardDesc error={status?.kind === "error"}>
        {status?.message ?? t("settings.systemPrompt.description")}
      </SettingsCardDesc>

      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {t("settings.systemPrompt.agentLabel")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <SettingsSelect value={agentId} disabled={busy} aria-label={t("settings.systemPrompt.agentLabel")} onValueChange={(value) => {
              if (value === "orchestrator" || value === "general") {
                setAgentId(value);
              }
            }} options={PROMPT_AGENTS.map((agent) => ({
              value: agent.id,
              label: t(agent.labelKey),
            }))} />
        </row>
      </SettingsRow>

      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            {t("settings.systemPrompt.activeLabel")}
          </text>
        </col>
        <row {...s.settingsRowControl}>
          <SettingsSelect value={selectedId} disabled={busy} aria-label={t("settings.systemPrompt.activeLabel")} onValueChange={(value) => void handleSelect(value)} options={[
              {
                value: DEFAULT_PRESET_ID,
                label: t("settings.systemPrompt.defaultOption"),
              },
              ...presets.map((preset) => ({
                value: preset.id,
                label: preset.name,
              })),
            ]} />
        </row>
      </SettingsRow>

      {editing ? (
        <col {...sPromptPresetCard.promptPresetEditor}>
          <TextField id="prompt-preset-name" value={editing.name} disabled={busy} label={t("settings.systemPrompt.nameLabel")} hideLabel placeholder={t("settings.systemPrompt.nameLabel")} onValueChange={(name) => setEditing({ ...editing, name })} />
          <input id="prompt-preset-content" {...sPromptPresetCard.promptPresetTextarea} multiline value={editing.content} readOnly={busy} opacity={busy ? DISABLED_OPACITY : undefined} spellcheck={false} label={t("settings.systemPrompt.title")} onInput={(content) => setEditing({ ...editing, content })} />
          <row {...sPromptPresetCard.promptPresetActions}>
            <Button size="sm" disabled={busy} onPress={() => void handleSave()}>{t("settings.systemPrompt.save")}</Button>
            <Button size="sm" disabled={busy} onPress={() => setEditing(null)}>{t("settings.systemPrompt.cancel")}</Button>
          </row>
        </col>
      ) : (
        <row {...sPromptPresetCard.promptPresetActions}>
          <Button size="sm" disabled={busy} onPress={() => void openEditor("new")}>{t("settings.systemPrompt.newFromDefault")}</Button>
          {!usingDefault ? (
            <>
              <Button size="sm" disabled={busy} onPress={() => void openEditor("edit")}>{t("settings.systemPrompt.edit")}</Button>
              <Button size="sm" disabled={busy} onPress={() => void openEditor("duplicate")}>{t("settings.systemPrompt.duplicate")}</Button>
              <row {...sPromptPresetCard.promptPresetActionsSpacer} />
              <Button variant="danger" size="sm" disabled={busy} onPress={() => setConfirmDelete(true)}>{t("settings.systemPrompt.delete")}</Button>
            </>
          ) : null}
        </row>
      )}
      <ConfirmDialog
        id="prompt-preset-delete"
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t("settings.systemPrompt.confirmDeleteTitle")}
        confirmLabel={t("settings.systemPrompt.delete")}
        onConfirm={handleDelete}
      />
    </SettingsCard>
  );
}
