import type { ComposerModelPickerConfig } from "../components/chat/Composer";
import type { useT } from "../i18n";
import { REASONING_OPTIONS, type ReasoningEffort } from "./stella-model-catalog";
import type { ModelSettings } from "./use-cloud-model-settings";

/** The composer's model pill and its quick menu, over a model picker's settings. */
export const composerModelPicker = (
  settings: ModelSettings,
  t: ReturnType<typeof useT>,
): ComposerModelPickerConfig => ({
  label: settings.label,
  loading: settings.loading && !settings.execution,
  effortLabel: t(`settings.reasoningEffort.${settings.effort}`),
  effortOptions: settings.supportsEffortSelection
    ? REASONING_OPTIONS.filter((option) => !settings.effortLevels || settings.effortLevels.includes(option.id)).map((option) => ({
        ...option,
        label: t(`settings.reasoningEffort.${option.id}`),
        selected: option.id === settings.effort,
      }))
    : [],
  recentModels: settings.models,
  onOpen: () => {
    void settings.refresh();
  },
  onSelectEffort: (id: string) => settings.selectEffort(id as ReasoningEffort),
  onSelectModel: settings.selectModel,
});
