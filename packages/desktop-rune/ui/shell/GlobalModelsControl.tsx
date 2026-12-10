import { useEffect, useMemo, useState } from "react";
import { isPaidBillingPlan, normalizeBillingPlan } from "@stella/contracts/billing-plans";
import { currentModelReference } from "@stella/contracts/engine-model-catalog";
import { openModelPicker } from "@/features/workspace-display/default-tabs";
import { OPEN_MODEL_PICKER_EVENT } from "@/global/billing/byok-action";
import { engineOverlay, useEngineOverlayFocus, useEngineOverlayOpen } from "@/shell/display/engine-overlay-store";
import { composerModelPin, useComposerModelPinned } from "@/features/chat/composer-model-pin-store";
import { preloadModelsPicker } from "@/shell/topbar/nav-surface-preloads";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useModelCatalog } from "@/global/settings/hooks/use-model-catalog";
import { getStellaResolvedModelName } from "@/global/settings/lib/model-catalog";
import { useNeedsOwnAi } from "@/features/own-ai/own-ai-state";
import {
  buildModelDefaultsMap,
  buildResolvedModelDefaultsMap,
  getLocalModelDefaults,
  getModelPickerDisplayLabel,
  normalizeModelOverrides,
} from "@/global/settings/lib/model-defaults";
import { getActiveEngineModelId } from "@/global/settings/lib/engine-model-routing";
import { useDestinationAntigravityModels, useModelDestination } from "@/features/execution-placement/use-model-destination";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { useUiState } from "@/context/ui-state";
import { useT } from "@/shared/i18n";
import { BrandIcon, PopoverHeader, Button, IconButton, Switch, type IconData } from "../kit";
import { useMenuTriggerPress } from "../kit/menu-switch";
import { fontSize, look, useTokens } from "../theme";
import { lazyScreen, useLazyReady } from "../kit/lazy";
import { Panel } from "./topbar/chrome";
import { ExecutionTargetFooter } from "./GlobalExecutionTargetControl";
import { useViewport } from "../kit/viewport";
import { useChatComputer } from "../global/devices/use-devices";
import {
  captureModelScope,
  followModelChat,
  isModelScopeCurrent,
  modelPreferences,
  readCachedModelPreferences,
} from "../settings/model-preferences";

const PICKER_WARM_DELAY_MS = 1500;

const AgentModelPicker = lazyScreen(
  () => import("@/settings/AgentModelPicker"),
  (module) => module.AgentModelPicker,
);

type LocalModelPreferences = NonNullable<
  Awaited<ReturnType<NonNullable<NonNullable<NonNullable<typeof window.desktop>["system"]>["getLocalModelPreferences"]>>>
>;

const BRAND_KEY_ALIASES: Record<string, string> = {
  claude: "anthropic",
  "claude-code": "anthropic",
  codex: "openai",
  "codex-cli": "openai",
  chatgpt: "openai",
  antigravity: "gemini",
  google: "gemini",
  zhipu: "zai",
  grok: "xai",
  "github-copilot": "githubcopilot",
};

function providerBrandKey(brand: string): string {
  return BRAND_KEY_ALIASES[brand] ?? brand;
}

function getModelBrandKey(modelId: string, providersById: Map<string, string>): string {
  if (!modelId || modelId === "stella/default" || modelId.startsWith("stella/")) return "stella";
  if (modelId.startsWith("claude-code/")) return "anthropic";
  if (modelId.startsWith("codex-cli/") || modelId.startsWith("codex/")) return "openai";
  if (modelId.startsWith("antigravity/")) return "gemini";
  return providersById.get(modelId) ?? modelId.split("/")[0] ?? "stella";
}

function shortenModelName(raw: string): string {
  const s = raw.trim();
  if (!s) return "Spark";
  return s
    .replace(/^Muse\s+/i, "")
    .replace(/^Claude\s+/i, "")
    .replace(/\s*·\s*Plan$/i, "");
}

function cleanDeviceName(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/\.local$/iu, "");
}

const DEVICE_ICON: IconData = {
  name: "topbar/ai-device-monitor",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></g>`,
};
const CLOUD_ICON: IconData = {
  name: "topbar/ai-device-cloud",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></g>`,
};
const BADGE_SIZE = 9;
const WORD_LOGO_SIZE = 16;
/** Side padding of the worded AI button: its word sits as far from the pill's edge as the icons' glyphs do. */
export const MODELS_WORD_PAD_X = 6;
/** At or below this window width the AI button drops its word and shows only the device icon. */
export const MODELS_ICON_ONLY_MAX_W = 760;
/** The worded button (default top bar) keeps "AI" down to here, then shows only the logo. */
const MODELS_WORD_LOGO_ONLY_MAX_W = 600;

/**
 * `look="word"`: the default top bar's AI button: the word followed by the current model's provider logo (Stella's mark
 * on Stella's own models), 28px tall like the icons beside it; at or below MODELS_WORD_LOGO_ONLY_MAX_W only the logo. The
 * place Stella works stays in the tooltip. `look="device"` (Looks' own bars): device icon, word, logo as a badge.
 */
export function GlobalModelsControl({ visible = true, look: lookStyle = "device" }: { visible?: boolean; placement?: "footer" | "topbar"; look?: "device" | "word" }) {
  const t = useTokens();
  const tr = useT();
  const engineLabel = tr("shell.models.aiLabel");
  const open = useEngineOverlayOpen();
  const modelPinned = useComposerModelPinned();
  const focus = useEngineOverlayFocus();
  const ready = useLazyReady(open && visible, AgentModelPicker);
  const narrow = useViewport((w) => w <= (lookStyle === "word" ? MODELS_WORD_LOGO_ONLY_MAX_W : MODELS_ICON_ONLY_MAX_W));
  const panelW = useViewport((w) => Math.min(380, w * 0.92), open);
  const panelH = useViewport((_, h) => Math.min(475, h * 0.8), open);
  const conversationId = useUiState().state.conversationId;
  const computer = useChatComputer(conversationId);
  const computerId = computer?.id ?? null;
  const computerName = computer?.name ?? "";

  const { isAuthenticated } = useAuthState();
  const { hasConnectedAccount } = useAuthSessionState();
  const billingStatus = useBackendValue("billing.status", isAuthenticated ? {} : "skip");
  const billingPlan = billingStatus ? normalizeBillingPlan(billingStatus.plan) : null;
  const devicesList = useBackendValue("devices.list", hasConnectedAccount ? {} : "skip");
  const { destination } = useModelDestination();
  const { allModels, defaults: stellaDefaultModels } = useModelCatalog({ includeGroups: false });
  const [preferences, setPreferences] = useState<LocalModelPreferences | null>(() => readCachedModelPreferences());
  const [thisDeviceId, setThisDeviceId] = useState<string | null>(null);

  useEffect(() => {
    followModelChat(computerId ? conversationId : null, computerName);
  }, [conversationId, computerId, computerName]);

  useEffect(() => {
    let live = true;
    void getDeviceIdOrNull().then((id) => {
      if (live) setThisDeviceId(id);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    let loadSeq = 0;
    const load = async () => {
      const seq = ++loadSeq;
      const scope = captureModelScope();
      const next = await modelPreferences.get(scope);
      if (!live || seq !== loadSeq || !isModelScopeCurrent(scope)) return;
      if (!next && !modelPreferences.remote()) return;
      setPreferences(next);
    };
    void load().catch(() => undefined);
    const onChanged = () => void load().catch(() => undefined);
    window.addEventListener("stella:local-model-preferences-changed", onChanged);
    return () => {
      live = false;
      window.removeEventListener("stella:local-model-preferences-changed", onChanged);
    };
  }, [conversationId, computerId]);

  useEffect(() => {
    if (visible && open) preloadModelsPicker();
  }, [open, visible]);

  useEffect(() => {
    if (!visible) return;
    const warm = () => { preloadModelsPicker(); void AgentModelPicker.preload(); };
    const handle = setTimeout(warm, PICKER_WARM_DELAY_MS);
    return () => clearTimeout(handle);
  }, [visible]);

  useEffect(() => {
    const handleOpenModelPicker = (event: Event) => {
      const provider = event instanceof CustomEvent ? (event.detail as { provider?: unknown } | null)?.provider : undefined;
      if (typeof provider === "string" && provider) engineOverlay.openAt(provider);
      else openModelPicker();
    };
    window.addEventListener(OPEN_MODEL_PICKER_EVENT, handleOpenModelPicker);
    return () => window.removeEventListener(OPEN_MODEL_PICKER_EVENT, handleOpenModelPicker);
  }, []);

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

  const modelDefaults = useMemo(
    () => (preferences ? getLocalModelDefaults(preferences.defaultModels, stellaDefaultModels) : undefined),
    [preferences, stellaDefaultModels],
  );
  const overrides = useMemo(
    () => (preferences ? normalizeModelOverrides(preferences.modelOverrides) : {}),
    [preferences],
  ) as Record<string, string | undefined>;
  const committedEngine = preferences?.agentRuntimeEngine ?? "default";
  const antigravityModels = useDestinationAntigravityModels();
  const currentId = getActiveEngineModelId(preferences) ?? currentModelReference(overrides.orchestrator ?? overrides.general ?? "", antigravityModels);
  const defaultModelId = useMemo(
    () => buildResolvedModelDefaultsMap(modelDefaults).orchestrator ?? buildModelDefaultsMap(modelDefaults).orchestrator ?? "",
    [modelDefaults],
  );
  const isStellaDefaultModel = (id: string) => id === "" || id === "stella/default";
  const stellaDefaultLabel = billingPlan && isPaidBillingPlan(billingPlan) ? "Terra" : "Spark";
  const isStellaPlanModel = committedEngine === "default" && isStellaDefaultModel(currentId);
  const resolvedId = currentId || defaultModelId;
  const rawModelLabel =
    preferences === null
      ? stellaDefaultLabel
      : isStellaPlanModel
        ? stellaDefaultLabel
        : isStellaDefaultModel(resolvedId)
          ? stellaDefaultLabel
          : getModelPickerDisplayLabel(resolvedId, modelNamesById);
  const needsOwnAi = useNeedsOwnAi();
  const modelLabel = needsOwnAi ? tr("chat.ownAi.title") : shortenModelName(rawModelLabel);
  const brandKey = isStellaPlanModel ? "stella" : getModelBrandKey(resolvedId, modelProvidersById);
  const providerBrand = providerBrandKey(brandKey);

  const localDeviceLabel = useMemo(() => {
    if (thisDeviceId && devicesList?.devices) {
      const match = devicesList.devices.find((d) => d.deviceId === thisDeviceId);
      const cleaned = cleanDeviceName(match?.label);
      if (cleaned) return cleaned;
    }
    if (computerName) return cleanDeviceName(computerName);
    return tr("shell.executionTarget.thisComputer");
  }, [computerName, devicesList, thisDeviceId, tr]);

  const deviceLabel =
    destination.kind === "cloud"
      ? tr("shell.executionTarget.cloud")
      : destination.kind === "device"
        ? cleanDeviceName(destination.place) || tr("shell.executionTarget.computer")
        : localDeviceLabel;

  const toggleModels = () => engineOverlay.setOpen(!open);
  useMenuTriggerPress(visible ? "work-models-button" : undefined, toggleModels);

  if (!visible) return null;

  const deviceIcon = destination.kind === "cloud" ? CLOUD_ICON : DEVICE_ICON;
  const badgeIcon = needsOwnAi ? null : <BrandIcon brand={providerBrand} size={BADGE_SIZE} />;
  const close = () => engineOverlay.setOpen(false);

  const buttonLabel = tr("shell.models.buttonLabel", { ai: engineLabel, model: modelLabel, device: deviceLabel });
  const buttonTitle = tr("shell.models.buttonTitle", { model: modelLabel, device: deviceLabel });
  const popover = (
    <Panel id="models-popover" anchor="work-models-button" open={open && ready} onClose={close} w={panelW} h={panelH} label={engineLabel}>
      <col grow={1} minH={0} pad={12}>
        <row w="full" pl={4} pb={10}>
          <PopoverHeader
            title={tr("shell.models.title")}
            trailing={
              <row gap={8} align="center">
                <text {...look(fontSize.sm, 400, { lh: 1.4 })} color={t.c.textWeak} nowrap onPress={() => composerModelPin.toggle()}>
                  {tr("shell.models.showInComposer")}
                </text>
                <Switch id="work-models-pin-switch" label={tr("shell.models.showInComposer")} hideLabel checked={modelPinned} onCheckedChange={() => composerModelPin.toggle()} />
              </row>
            }
          />
        </row>
        <col grow={1} minH={0} minW={0} clip={0}>
          <AgentModelPicker active={open} focusSection={focus} />
        </col>
        <ExecutionTargetFooter active={open} onClose={close} />
      </col>
    </Panel>
  );

  if (lookStyle === "word") {
    const logo = <BrandIcon brand={providerBrand} size={WORD_LOGO_SIZE} />;
    return (
      <>
        <box shrink={false}>
          <Button
            id="work-models-button"
            slot="topbar.button"
            about={{ id: "work-models-button" }}
            variant="ghost"
            size="sm"
            padX={MODELS_WORD_PAD_X}
            leading={narrow ? logo : undefined}
            trailing={narrow ? undefined : logo}
            label={buttonLabel}
            title={buttonTitle}
            expanded={open}
            selected={open}
            noWindowDrag
            onPress={toggleModels}
            onHover={(inside) => inside && preloadModelsPicker()}
          >
            {narrow ? undefined : engineLabel}
          </Button>
        </box>
        {popover}
      </>
    );
  }

  return (
    <>
      <box shrink={false}>
        {narrow ? (
          <IconButton
            id="work-models-button"
            slot="topbar.button"
            about={{ id: "work-models-button" }}
            icon={deviceIcon}
            label={tr("shell.models.buttonLabel", { ai: engineLabel, model: modelLabel, device: deviceLabel })}
            title={tr("shell.models.buttonTitle", { model: modelLabel, device: deviceLabel })}
            titleSide="bottom"
            noWindowDrag
            active={open}
            onPress={toggleModels}
            onHover={(inside) => inside && preloadModelsPicker()}
          />
        ) : (
          <Button
            id="work-models-button"
            slot="topbar.button"
            about={{ id: "work-models-button" }}
            variant="ghost"
            icon={deviceIcon}
            label={tr("shell.models.buttonLabel", { ai: engineLabel, model: modelLabel, device: deviceLabel })}
            title={tr("shell.models.buttonTitle", { model: modelLabel, device: deviceLabel })}
            expanded={open}
            noWindowDrag
            onPress={toggleModels}
            onHover={(inside) => inside && preloadModelsPicker()}
          >
            {engineLabel}
          </Button>
        )}
        <box absolute={narrow ? { top: 3, right: 2 } : { top: 3, right: 3 }} inert>
          {badgeIcon}
        </box>
      </box>
      {popover}
    </>
  );
}
