import { Button, Checkbox, Dialog, DialogDescription, DialogHeader, DialogTitle } from "../kit";
import { useProviderConnectedDialog } from "./ProviderConnectedDialog.styles";
import { useCallback, useEffect, useMemo, useState } from "react";
import { PROVIDER_CREDENTIALS } from "@/global/settings/lib/llm-providers";
import { PROVIDER_CONNECTED_EVENT, } from "@/global/settings/hooks/use-llm-credentials";
import { useT } from "@/shared/i18n";
import { ASSISTANT_AGENT_KEYS, DEFAULT_MODEL_BY_PROVIDER, } from "@/global/settings/lib/provider-default-models";
const PROVIDER_SURFACES = {
    openai: { assistant: true, image: "openai", voice: "openai" },
    anthropic: { assistant: true, image: null, voice: null },
    google: { assistant: true, image: null, voice: null },
    meta: { assistant: true, image: null, voice: null },
    openrouter: { assistant: true, image: "openrouter", voice: null },
    fal: { assistant: false, image: "fal", voice: null },
    xai: { assistant: true, image: null, voice: "xai" },
};
export function ProviderConnectedDialog() {
  const s = useProviderConnectedDialog();
    const t = useT();
    const [stage, setStage] = useState(null);
    const [assistant, setAssistant] = useState(true);
    const [image, setImage] = useState(true);
    const [voice, setVoice] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    useEffect(() => {
        const handler = (event) => {
            const detail = event.detail;
            const surfaces = PROVIDER_SURFACES[detail.provider];
            if (!surfaces)
                return;
            const offeredCount = (surfaces.assistant ? 1 : 0) +
                (surfaces.image ? 1 : 0) +
                (surfaces.voice ? 1 : 0);
            if (offeredCount === 0)
                return;
            if (offeredCount === 1) {
                if (!surfaces.assistant && (surfaces.image || surfaces.voice)) {
                    const patch = {};
                    if (surfaces.image) {
                        patch.imageGeneration = { provider: surfaces.image };
                    }
                    if (surfaces.voice) {
                        patch.realtimeVoice = { provider: surfaces.voice };
                    }
                    void window.desktop?.system
                        ?.setLocalModelPreferences?.(patch)
                        .then(() => {
                        window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
                    });
                }
                return;
            }
            const llmEntry = PROVIDER_CREDENTIALS.find((entry) => entry.key === detail.provider);
            setStage({
                detail,
                surfaces,
                providerLabel: llmEntry?.label ?? detail.provider,
            });
            setAssistant(surfaces.assistant);
            setImage(Boolean(surfaces.image));
            setVoice(Boolean(surfaces.voice));
            setError(null);
        };
        window.addEventListener(PROVIDER_CONNECTED_EVENT, handler);
        return () => window.removeEventListener(PROVIDER_CONNECTED_EVENT, handler);
    }, []);
    const onClose = useCallback(() => {
        setStage(null);
        setError(null);
    }, []);
    const onApply = useCallback(async () => {
        if (!stage)
            return;
        const { detail, surfaces } = stage;
        const patch = {};
        if (surfaces.assistant && assistant) {
            const existing = (await window.desktop?.system?.getLocalModelPreferences?.())
                ?.modelOverrides ?? {};
            const next = { ...existing };
            const model = DEFAULT_MODEL_BY_PROVIDER[detail.provider];
            if (model) {
                for (const key of ASSISTANT_AGENT_KEYS) {
                    next[key] = model;
                }
                patch.modelOverrides = next;
            }
        }
        if (surfaces.image && image) {
            patch.imageGeneration = { provider: surfaces.image };
        }
        if (surfaces.voice && voice) {
            patch.realtimeVoice = { provider: surfaces.voice };
        }
        if (Object.keys(patch).length === 0) {
            onClose();
            return;
        }
        setBusy(true);
        setError(null);
        try {
            await window.desktop?.system?.setLocalModelPreferences?.(patch);
            window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
            onClose();
        }
        catch (caught) {
            setError(caught instanceof Error
                ? caught.message
                : t("settings.providerConnected.errors.apply"));
        }
        finally {
            setBusy(false);
        }
    }, [assistant, image, onClose, stage, t, voice]);
    const anyChecked = useMemo(() => {
        if (!stage)
            return false;
        const { surfaces } = stage;
        return ((surfaces.assistant && assistant) ||
            (Boolean(surfaces.image) && image) ||
            (Boolean(surfaces.voice) && voice));
    }, [assistant, image, stage, voice]);
    if (!stage)
        return null;
    const { providerLabel, surfaces } = stage;
    return (<Dialog id="provider-connected" open onOpenChange={(open) => (open ? null : onClose())} fit label={t("settings.providerConnected.title", { provider: providerLabel })}>
        <DialogHeader>
            <DialogTitle>
              {t("settings.providerConnected.title", { provider: providerLabel })}
            </DialogTitle>
        </DialogHeader>
            <DialogDescription>
              {t("settings.providerConnected.description", {
                  provider: providerLabel,
              })}
            </DialogDescription>
        <col w="full" {...s.providerConnectedDialog_dialogBody} {...s.providerConnectedDialogBody}>
          {surfaces.assistant ? (<row {...s.providerConnectedRow}>
              <Checkbox id="provider-connected-assistant" checked={assistant} onCheckedChange={setAssistant} label={t("settings.providerConnected.assistant.label")} hideLabel />
              <col {...s.providerConnectedRow_span}>
                <text {...s.providerConnectedRowLabel}>
                  {t("settings.providerConnected.assistant.label")}
                </text>
                <text {...s.providerConnectedRowDesc}>
                  {t("settings.providerConnected.assistant.description", {
                    provider: providerLabel,
                })}
                </text>
              </col>
            </row>) : null}
          {surfaces.image ? (<row {...s.providerConnectedRow}>
              <Checkbox id="provider-connected-image" checked={image} onCheckedChange={setImage} label={t("settings.providerConnected.image.label")} hideLabel />
              <col {...s.providerConnectedRow_span}>
                <text {...s.providerConnectedRowLabel}>
                  {t("settings.providerConnected.image.label")}
                </text>
                <text {...s.providerConnectedRowDesc}>
                  {t("settings.providerConnected.image.description", {
                    provider: providerLabel,
                })}
                </text>
              </col>
            </row>) : null}
          {surfaces.voice ? (<row {...s.providerConnectedRow}>
              <Checkbox id="provider-connected-voice" checked={voice} onCheckedChange={setVoice} label={t("settings.providerConnected.voice.label")} hideLabel />
              <col {...s.providerConnectedRow_span}>
                <text {...s.providerConnectedRowLabel}>
                  {t("settings.providerConnected.voice.label")}
                </text>
                <text {...s.providerConnectedRowDesc}>
                  {t("settings.providerConnected.voice.description", {
                    provider: providerLabel,
                })}
                </text>
              </col>
            </row>) : null}
          {error ? (<text w="full" {...s.providerConnectedError} role="alert">
              {error}
            </text>) : null}
          <row {...s.providerConnectedActions}>
            <Button size="lg" onPress={onClose} disabled={busy}>{t("settings.providerConnected.skip")}</Button>
            <Button variant="primary" size="lg" onPress={() => void onApply()} disabled={busy || !anyChecked}>{busy
                ? t("settings.providerConnected.applying")
                : t("settings.providerConnected.apply")}</Button>
          </row>
        </col>
    </Dialog>);
}
