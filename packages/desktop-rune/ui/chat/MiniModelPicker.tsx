import { LocalFastModeSwitch } from "../settings/FastModeSwitch";
import { currentModelReference } from "@stella/contracts/engine-model-catalog";
import { isPaidBillingPlan, normalizeBillingPlan } from "@stella/contracts/billing-plans";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useStellaModelsSignIn } from "@/global/auth/hooks/use-stella-models-sign-in";
import { saveModelSelection } from "@/global/settings/lib/save-model-selection";
import { openModelPicker } from "@/features/workspace-display/default-tabs";
import { useModelCatalog } from "@/global/settings/hooks/use-model-catalog";
import { getStellaResolvedModelName } from "@/global/settings/lib/model-catalog";
import { buildModelDefaultsMap, buildResolvedModelDefaultsMap, getConfigurableAgents, getLocalModelDefaults, getModelPickerDisplayLabel, normalizeModelOverrides } from "@/global/settings/lib/model-defaults";
import { buildEngineReasoningPatch, buildRecentModelSelectionPatch, getActiveEngineModelId, isStellaModelId } from "@/global/settings/lib/engine-model-routing";
import { listReasoningEffortOptions, reasoningLevelsForModel } from "@/global/settings/lib/reasoning-effort-options";
import { normalizeReasoningEffortLevel, reasoningEffortRunsAt } from "@stella/contracts/reasoning-effort";
import { useOpenCode } from "@/features/opencode/use-open-code";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { buildRecentModelRows, createKnownModelIdPredicate, readRecentModels, recordRecentModel } from "@/global/settings/lib/recent-models";
import { modelBlockedAt, planOfModel, useDestinationAntigravityModels, useModelDestination } from "@/features/execution-placement/use-model-destination";
import { useClaudeFableUsesCredits } from "@/features/claude/use-claude-fable-credits";
import { isClaudeFableModel } from "@stella/contracts/claude-plan";
import { enginePlaceBadge } from "@/global/execution-placement/EnginePlace";
import { useT } from "@/shared/i18n";
import { showToast, BrandIcon, Icon, Icons, Popover } from "../kit";
import { APP_TRACKING, derive, fontSize, look, mixOklch, radius, useTokens } from "../theme";
import { systemFontFamily } from "../theme/system-font";
import { panelSurface } from "./surfaces";
import { modelPreferences } from "../settings/model-preferences";

type LocalModelPreferences = NonNullable<Awaited<ReturnType<NonNullable<NonNullable<NonNullable<typeof window.desktop>["system"]>["getLocalModelPreferences"]>>>>;
type RecentRow = ReturnType<typeof buildRecentModelRows>[number];

const ASSISTANT_AGENT_KEYS = ["orchestrator", "general"];
const NO_EXCLUDED_IDS = new Set<string>();
const XS_MEDIUM = look(fontSize.xs, 500, { em: 0, lh: 1.5, family: systemFontFamily() });
const TRIGGER_LABEL = { ...look(fontSize.xs, 400), tracking: APP_TRACKING };
const TRIGGER_MAX_W = 180;
const POPOVER_W = 292;

const getModelBrandKey = (modelId: string, providersById: Map<string, string>) => {
  if (modelId.startsWith("claude-code/")) return "anthropic";
  if (modelId.startsWith("codex-cli/")) return "openai";
  return providersById.get(modelId) ?? modelId.split("/")[0] ?? "stella";
};

let cachedMiniPickerPreferences: LocalModelPreferences | null = null;

const useMiniPickerLook = () =>
  derive(useTokens(), "chat:mini-model-picker", (k) => ({
    hover: mixOklch(k.c.foreground, 6, "transparent"),
    focus: mixOklch(k.c.primary, 38, "transparent"),
  }));

export const MiniModelPicker = memo(function MiniModelPicker() {
  const t = useT();
  const tokens = useTokens();
  const c = tokens.c;
  const l = useMiniPickerLook();
  const { isAuthenticated } = useAuthState();
  const billingStatus = useBackendValue("billing.status", isAuthenticated ? {} : "skip");
  const billingPlan = billingStatus ? normalizeBillingPlan(billingStatus.plan) : null;
  const { allModels, defaults: stellaDefaultModels } = useModelCatalog();
  const [preferences, setPreferencesRaw] = useState<LocalModelPreferences | null>(cachedMiniPickerPreferences);
  const [recentIds, setRecentIds] = useState(() => readRecentModels());
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const writeSeqRef = useRef(0);
  const preferencesRef = useRef<LocalModelPreferences | null>(preferences);
  preferencesRef.current = preferences;
  const setPreferences = useCallback((next: LocalModelPreferences | null) => {
    if (next) cachedMiniPickerPreferences = next;
    preferencesRef.current = next;
    setPreferencesRaw(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadPreferences = async () => {
      const next = await modelPreferences.get();
      if (cancelled || (!next && !modelPreferences.remote())) return;
      if (next) cachedMiniPickerPreferences = next;
      preferencesRef.current = next;
      setPreferencesRaw(next);
    };
    void loadPreferences().catch(() => undefined);
    const handlePreferencesChanged = () => void loadPreferences().catch(() => undefined);
    window.addEventListener("stella:local-model-preferences-changed", handlePreferencesChanged);
    return () => {
      cancelled = true;
      window.removeEventListener("stella:local-model-preferences-changed", handlePreferencesChanged);
    };
  }, []);

  useEffect(() => {
    if (open) setRecentIds(readRecentModels());
  }, [open]);

  const applyPreferencesPatch = useCallback(
    async (patch: Partial<LocalModelPreferences>, errorLabel: string) => {
      const current = preferencesRef.current;
      if (!current || pendingRef.current) return;
      const previous = current;
      const seq = ++writeSeqRef.current;
      pendingRef.current = true;
      setPending(true);
      setPreferences({ ...current, ...patch });
      try {
        const saved = await modelPreferences.set(patch);
        if (saved && writeSeqRef.current === seq) setPreferences(saved);
        window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
      } catch (caught) {
        if (writeSeqRef.current === seq) setPreferences(previous);
        showToast({ title: t("app.chat.miniModelPicker.updateFailedTitle"), description: caught instanceof Error ? caught.message : errorLabel, variant: "error" });
      } finally {
        if (writeSeqRef.current === seq) {
          pendingRef.current = false;
          setPending(false);
        }
      }
    },
    [setPreferences, t],
  );

  const recordRecent = useCallback((id: string) => {
    setRecentIds(recordRecentModel(id));
  }, []);

  const closePopover = useCallback(() => setOpen(false), []);

  const modelNamesById = useMemo(() => {
    const next = new Map<string, string>();
    for (const model of allModels) {
      const label = model.provider === "stella" ? getStellaResolvedModelName(model) : model.name;
      next.set(model.id, label);
      if (model.upstreamModel) next.set(model.upstreamModel, label);
    }
    return next;
  }, [allModels]);
  const modelProvidersById = useMemo(() => {
    const next = new Map<string, string>();
    for (const model of allModels) {
      next.set(model.id, model.provider);
      if (model.upstreamModel) next.set(model.upstreamModel, model.provider);
    }
    return next;
  }, [allModels]);
  const modelDefaults = useMemo(() => (preferences ? getLocalModelDefaults(preferences.defaultModels, stellaDefaultModels) : undefined), [preferences, stellaDefaultModels]);
  const overrides = useMemo(() => (preferences ? normalizeModelOverrides(preferences.modelOverrides) : {}), [preferences]) as Record<string, string | undefined>;
  const committedEngine = preferences?.agentRuntimeEngine ?? "default";
  const antigravityModels = useDestinationAntigravityModels();
  const currentId = getActiveEngineModelId(preferences) ?? currentModelReference(overrides.orchestrator ?? overrides.general ?? "", antigravityModels);
  const defaultModelId = useMemo(() => buildResolvedModelDefaultsMap(modelDefaults).orchestrator ?? buildModelDefaultsMap(modelDefaults).orchestrator ?? "", [modelDefaults]);
  const isStellaDefaultModel = (id: string) => id === "" || id === "stella/default";
  const stellaDefaultLabel = billingPlan && isPaidBillingPlan(billingPlan)
    ? `Terra · ${t("app.chat.miniModelPicker.planSuffix")}`
    : "Muse Spark";
  const isStellaPlanModel = committedEngine === "default" && isStellaDefaultModel(currentId);
  const labelForModel = useCallback(
    (id: string) => (id === "" || id === "stella/default" ? stellaDefaultLabel : getModelPickerDisplayLabel(id, modelNamesById)),
    [modelNamesById, stellaDefaultLabel],
  );
  const triggerLabel = preferences === null ? t("app.chat.miniModelPicker.loading") : isStellaPlanModel ? stellaDefaultLabel : labelForModel(currentId || defaultModelId);
  const triggerBrand = isStellaPlanModel ? "stella" : getModelBrandKey(currentId || defaultModelId, modelProvidersById);

  return (
    <Popover
      id="chat-mini-model-picker"
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="end"
      sideOffset={8}
      width={POPOVER_W}
      pad={6 + 1}
      label={t("app.chat.miniModelPicker.popoverLabel")}
      trigger={({ id, toggle }) => (
        <row
          id={id}
          onPress={toggle}
          role="button"
          label={t("app.chat.miniModelPicker.triggerLabel", { model: triggerLabel })}
          title={triggerLabel}
          focusable
          expanded={open}
          minH={24}
          maxW={TRIGGER_MAX_W}
          px={12 + 1}
          py={5 + 1}
          gap={5}
          align="center"
          justify="center"
          radius={radius.full}
          fill={open ? l.hover : undefined}
          hover={c.ghostHover}
          press={c.ghostPress}
          hoverColor={c.textBase}
          focusRing={{ width: 2, offset: 2, color: c.ring }}
          motion={{ dur: 0.15 }}
        >
          <box opacity={0.85} shrink={false}>
            <BrandIcon brand={triggerBrand} size={13} />
          </box>
          <text {...TRIGGER_LABEL} color={open ? c.textStrong : c.textWeak} minW={0} shrink nowrap truncate>
            {triggerLabel}
          </text>
        </row>
      )}
    >
      {open ? (
        <MiniModelPickerPopoverBody
          preferences={preferences}
          pending={pending}
          recentIds={recentIds}
          onApplyPreferencesPatch={applyPreferencesPatch}
          onRecordRecent={recordRecent}
          allModels={allModels}
          modelDefaults={modelDefaults}
          modelProvidersById={modelProvidersById}
          committedEngine={committedEngine}
          currentId={currentId}
          defaultModelId={defaultModelId}
          isStellaPlanModel={isStellaPlanModel}
          labelForModel={labelForModel}
          onClose={closePopover}
        />
      ) : null}
    </Popover>
  );
});

type MiniModelPickerPopoverBodyProps = {
  preferences: LocalModelPreferences | null;
  pending: boolean;
  recentIds: string[];
  onApplyPreferencesPatch: (patch: Partial<LocalModelPreferences>, errorLabel: string) => Promise<void>;
  onRecordRecent: (id: string) => void;
  allModels: ReturnType<typeof useModelCatalog>["allModels"];
  modelDefaults: ReturnType<typeof getLocalModelDefaults> | undefined;
  modelProvidersById: Map<string, string>;
  committedEngine: LocalModelPreferences["agentRuntimeEngine"];
  currentId: string;
  defaultModelId: string;
  isStellaPlanModel: boolean;
  labelForModel: (id: string) => string;
  onClose: () => void;
};

function MiniModelPickerPopoverBody({
  preferences,
  pending,
  recentIds,
  onApplyPreferencesPatch,
  onRecordRecent,
  allModels,
  modelDefaults,
  modelProvidersById,
  committedEngine,
  currentId,
  defaultModelId,
  isStellaPlanModel,
  labelForModel,
  onClose,
}: MiniModelPickerPopoverBodyProps) {
  const t = useT();
  const tokens = useTokens();
  const c = tokens.c;
  const panel = panelSurface(tokens);
  const l = useMiniPickerLook();
  const { destination } = useModelDestination();
  const antigravityHere = useAntigravity().status;
  const openCode = useOpenCode(destination.kind === "here" && [currentId, ...recentIds].some((id) => id.startsWith("opencode-cli/")));
  const askToSignInForStella = useStellaModelsSignIn();

  const configurableAgentKeys = useMemo(() => getConfigurableAgents(modelDefaults).map((agent) => agent.key), [modelDefaults]);
  const reasoningLevels = reasoningLevelsForModel({
    engine: committedEngine,
    modelId: currentId || defaultModelId,
    models: allModels,
    antigravityModels: destination.kind === "here" ? antigravityHere?.models : destination.antigravityModels,
  });
  const reasoningEffortOptions = listReasoningEffortOptions(reasoningLevels);
  const currentReasoningEffort = reasoningEffortRunsAt(
    normalizeReasoningEffortLevel(
      committedEngine === "codex_cli" ? preferences?.codexReasoningEffort : committedEngine === "claude_code_local" ? preferences?.claudeCodeReasoningEffort : (preferences?.reasoningEfforts?.orchestrator ?? preferences?.reasoningEfforts?.general),
    ),
    reasoningLevels,
  );
  const fableOnCredits = useClaudeFableUsesCredits(destination);
  const hiddenFable = useCallback((id: string) => fableOnCredits && id.startsWith("claude-code/") && isClaudeFableModel(id), [fableOnCredits]);
  const isKnownModelId = useMemo(() => {
    const known = createKnownModelIdPredicate(new Set(allModels.map((model) => model.id)));
    return (id: string) => {
      if (destination.kind === "here" && id.startsWith("opencode-cli/")) {
        return !openCode.error && !!openCode.data?.models.some((model) => `opencode-cli/${model.id}` === id);
      }
      return known(id) && !hiddenFable(id);
    };
  }, [allModels, destination.kind, hiddenFable, openCode.data, openCode.error]);
  const recentRows = useMemo(() => buildRecentModelRows({ currentId: hiddenFable(currentId) ? "" : currentId, recentIds, excludeIds: NO_EXCLUDED_IDS, isKnownModelId, limit: 5 }), [currentId, hiddenFable, isKnownModelId, recentIds]);

  const handleReasoningEffortSelect = useCallback(
    (effort: Parameters<typeof buildEngineReasoningPatch>[2]) => {
      if (!preferences) return;
      const patch = buildEngineReasoningPatch(preferences, preferences.agentRuntimeEngine, effort, ASSISTANT_AGENT_KEYS);
      void onApplyPreferencesPatch(patch, t("app.chat.miniModelPicker.reasoningUpdateFailed"));
    },
    [onApplyPreferencesPatch, preferences, t],
  );

  const handleRecentSelect = useCallback(
    (row: RecentRow) => {
      if (!preferences || pending) return;
      onClose();
      if (row.id === currentId || row.unavailable || modelBlockedAt(destination, row.id)) return;
      const target = { assistant: true as const, configurableAgentKeys };
      if (!modelPreferences.remote() && isStellaModelId(row.id) && askToSignInForStella(() => void saveModelSelection(row.id, target))) return;
      const patch = buildRecentModelSelectionPatch(preferences, row.id, target);
      onRecordRecent(row.id);
      void onApplyPreferencesPatch(patch, t("app.chat.miniModelPicker.modelUpdateFailed"));
    },
    [askToSignInForStella, configurableAgentKeys, currentId, destination, onApplyPreferencesPatch, onClose, onRecordRecent, pending, preferences, t],
  );

  const handleOpenFullPicker = useCallback(() => {
    onClose();
    openModelPicker();
  }, [onClose]);

  const reasoningDisabled = !preferences || pending;

  return (
    <>
      <LocalFastModeSwitch id="mini-model-fast-mode" preferences={preferences} disabled={reasoningDisabled}
        onPatch={(patch) => void onApplyPreferencesPatch(patch, t("app.chat.miniModelPicker.modelUpdateFailed"))} />
      {!isStellaPlanModel && reasoningEffortOptions.length > 0 ? (
        <row w="full" align="center" gap={6} py={2} px={4}>
          <Icon icon={Icons.stella.Lightbulb} size={14} strokeWidth={1.75} color={c.textMuted} />
          <row role="radiogroup" label={t("app.chat.miniModelPicker.reasoningEffortLabel")} grow={1} minW={0} gap={2} pad={2} radius={radius.full} scrollX focusGroup>
            {reasoningEffortOptions.map((option) => {
              const active = currentReasoningEffort === option.id;
              return (
                <box
                  key={option.id}
                  role="radio"
                  checked={active}
                  label={t(option.labelKey)}
                  focusable={!reasoningDisabled}
                  disabled={reasoningDisabled}
                  grow={1}
                  basis="auto"
                  shrink={false}
                  minH={26}
                  py={4 + 1}
                  px={7 + 1}
                  center
                  radius={radius.full}
                  fill={active ? c.background : undefined}
                  gradient={active ? panel.gradient : undefined}
                  border={active ? panel.border : undefined}
                  hoverFill={reasoningDisabled || active ? undefined : l.hover}
                  focusFill={reasoningDisabled || active ? undefined : l.hover}
                  hoverColor={reasoningDisabled ? undefined : c.textStrong}
                  opacity={reasoningDisabled ? 0.5 : undefined}
                  onPress={reasoningDisabled ? undefined : () => handleReasoningEffortSelect(option.id)}
                >
                  <text {...XS_MEDIUM} color={active ? c.textStrong : c.textWeak} nowrap>
                    {t(option.labelKey)}
                  </text>
                </box>
              );
            })}
          </row>
        </row>
      ) : null}
      {recentRows.length > 0 ? (
        <col role="listbox" label={t("app.chat.miniModelPicker.modelsLabel")} w="full" gap={1} mt={isStellaPlanModel || reasoningEffortOptions.length === 0 ? 0 : 4} align="stretch" focusGroup>
          {recentRows.some((row) => row.id.startsWith("opencode-cli/")) ? (
            <text w="full" px={9} py={4} {...XS_MEDIUM} color={c.textWeak}>OpenCode · {t("settings.engineAccounts.openCodeFree")}</text>
          ) : null}
          {recentRows.map((row) => {
            const selected = row.id === currentId;
            const blocked = modelBlockedAt(destination, row.id);
            const plan = planOfModel(row.id);
            const note = row.unavailable || blocked === "unavailable"
              ? t("app.chat.miniModelPicker.unavailable")
              : blocked === "only-here"
                ? t("settings.engineAccounts.whereComputer")
                : blocked
                  ? t("settings.engineAccounts.claude.noteSignedOut", { place: destination.kind === "here" ? "" : destination.placeStart })
                  : plan
                    ? enginePlaceBadge(t, destination, plan)
                    : undefined;
            const disabled = pending || row.unavailable || Boolean(blocked);
            const name = labelForModel(row.id);
            return (
              <ModelRow key={row.id} selected={selected} disabled={disabled} label={name} note={note} brand={getModelBrandKey(row.id, modelProvidersById)} onPress={() => handleRecentSelect(row)} />
            );
          })}
        </col>
      ) : null}
      <col w="full" mt={5} pt={5 + 1} borderSides={[1, 0, 0, 0]} border={c.borderWeak} align="stretch">
        <ModelRow label={t("app.chat.miniModelPicker.moreModels")} more onPress={handleOpenFullPicker} />
      </col>
    </>
  );
}

function ModelRow({ label, note, brand, selected = false, disabled = false, more = false, onPress }: { label: string; note?: string; brand?: string; selected?: boolean; disabled?: boolean; more?: boolean; onPress: () => void }) {
  const c = useTokens().c;
  const l = useMiniPickerLook();
  const textColor = selected ? c.selectText : more ? c.textWeak : c.textBase;
  return (
    <row
      role={more ? "button" : "option"}
      selected={more ? undefined : selected}
      label={label}
      focusable={!disabled}
      disabled={disabled}
      w="full"
      minH={32}
      py={4 + 1}
      px={8 + 1}
      gap={8}
      align="center"
      radius={radius.sm}
      fill={selected ? c.selectFill : undefined}
      border={selected ? c.selectBorder : undefined}
      hoverFill={disabled || selected ? undefined : l.hover}
      hoverColor={disabled || selected ? undefined : c.textStrong}
      focusRing={{ width: 1, offset: -1, color: l.focus }}
      opacity={disabled ? 0.6 : undefined}
      motion={{ dur: 0.08 }}
      onPress={disabled ? undefined : onPress}
    >
      <box opacity={more ? undefined : selected ? 1 : 0.85} shrink={false}>
        {more ? <Icon icon={Icons.stella.SlidersHorizontal} size={14} strokeWidth={1.75} color={c.textWeaker} /> : <BrandIcon brand={brand ?? "stella"} size={14} />}
      </box>
      <text {...XS_MEDIUM} color={textColor} grow={1} minW={0} shrink nowrap truncate>
        {label}
      </text>
      {note ? (
        <text maxW="50%" minW={0} shrink size={fontSize["2xs"]} color={c.textWeaker} nowrap truncate title={note}>
          {note}
        </text>
      ) : null}
    </row>
  );
}
