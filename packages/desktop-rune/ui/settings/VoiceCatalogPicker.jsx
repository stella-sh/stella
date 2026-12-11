import { DropdownMenu, Icon, Icons, MenuItem, Segmented, focusRingFor } from "../kit";
import { useTokens } from "../theme";
import { useVoiceCatalogPicker } from "./VoiceCatalogPicker.styles";
import { useCallback, useId, useMemo, useState } from "react";
import { DEFAULT_STELLA_TTS_VOICE, STELLA_TTS_VOICES, getDefaultRealtimeVoice, getRealtimeVoiceCatalog, } from "@stella/contracts/realtime-voice-catalog";
import { resolveReadAloudProvider, resolveRealtimeUnderlyingProvider, } from "@stella/contracts/local-preferences";
import { useT } from "@/shared/i18n";
function VoiceStepper({ catalog, activeVoiceId, sourceLabel, onPick, disabled }) {
  const s = useVoiceCatalogPicker();
    const t = useT();
    const focusRing = focusRingFor(useTokens());
    const menuId = `voice-menu-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
    const [menuOpen, setMenuOpen] = useState(false);
    const activeIndex = useMemo(() => {
        const idx = catalog.findIndex((entry) => entry.id === activeVoiceId);
        return idx === -1 ? 0 : idx;
    }, [catalog, activeVoiceId]);
    const activeEntry = catalog[activeIndex] ?? catalog[0];
    const cycleBy = useCallback((delta) => {
        if (disabled || catalog.length === 0)
            return;
        const next = (activeIndex + delta + catalog.length) % catalog.length;
        onPick(catalog[next].id);
    }, [activeIndex, catalog, disabled, onPick]);
    const handleDropdownPick = useCallback((voiceId) => {
        if (disabled)
            return;
        onPick(voiceId);
    }, [disabled, onPick]);
    return (<col {...s.voiceCatalogStepperWrap}>
        <box {...s.voiceCatalogStepper} role="group" label={t("settings.voiceCatalog.label")}>
          <row role="button" focusable={!(disabled || catalog.length < 2)} focusRing={focusRing} {...s.voiceCatalogStepperArrow} onPress={disabled || catalog.length < 2 ? undefined : () => cycleBy(-1)} disabled={disabled || catalog.length < 2} label={t("settings.voiceCatalog.previousVoice")} {...((disabled || catalog.length < 2) ? s.voiceCatalogStepperArrowDisabled : null)}>
            <Icon icon={Icons.stella.ChevronLeft} size={14} strokeWidth={2} color={s.voiceCatalogStepperArrow.color} />
          </row>
          <DropdownMenu id={menuId} open={menuOpen} onOpenChange={setMenuOpen} side="top" align="center" sideOffset={6} maxW={280} maxH={260} trigger={({ id, open, toggle }) => (
              <row id={id} role="button" focusable={!disabled} focusRing={focusRing} expanded={open} label={t("settings.voiceCatalog.menuAriaLabel", { source: sourceLabel })} {...s.voiceCatalogStepperCurrent} onPress={disabled ? undefined : toggle} {...((disabled) ? s.voiceCatalogStepperCurrentDisabled : null)}>
                <text {...s.voiceCatalogStepperCurrent} {...s.voiceCatalogStepperName} px={0} border={undefined} borderSides={undefined} hover={undefined} focusFill={undefined}>
                  {activeEntry?.label ?? "—"}
                </text>
                <Icon icon={Icons.stella.ChevronDown} size={12} strokeWidth={2} color={s.voiceCatalogStepperCurrent.color} />
              </row>
            )}>
              {catalog.map((voice) => {
            const selected = voice.id === activeVoiceId;
            return (<MenuItem key={voice.id} onSelect={() => handleDropdownPick(voice.id)} disabled={disabled} label={voice.label} trailing={selected ? (<Icon icon={Icons.stella.Check} size={13} color={s.voiceCatalogMenuItemCheck.color} />) : undefined}>
                    <col {...s.voiceCatalogMenuItemText}>
                      <text {...s.voiceCatalogMenuItemName}>
                        {voice.label}
                      </text>
                      <text {...s.voiceCatalogMenuItemDesc}>
                        {voice.description}
                      </text>
                    </col>
                  </MenuItem>);
        })}
          </DropdownMenu>
          <row role="button" focusable={!(disabled || catalog.length < 2)} focusRing={focusRing} {...s.voiceCatalogStepperArrow} onPress={disabled || catalog.length < 2 ? undefined : () => cycleBy(1)} disabled={disabled || catalog.length < 2} label={t("settings.voiceCatalog.nextVoice")} {...((disabled || catalog.length < 2) ? s.voiceCatalogStepperArrowDisabled : null)}>
            <Icon icon={Icons.stella.ChevronRight} size={14} strokeWidth={2} color={s.voiceCatalogStepperArrow.color} />
          </row>
        </box>
        {activeEntry?.description ? (<text w="full" {...s.voiceCatalogStepperDesc}>{activeEntry.description}</text>) : null}
      </col>);
}
export function VoiceCatalogPicker({ voiceProvider, selectedVoices, onSelectVoice, readAloudProvider, onSelectReadAloudProvider, onSelectReadAloudVoice, disabled = false, }) {
  const s = useVoiceCatalogPicker();
    const t = useT();
    const underlyingProvider = resolveRealtimeUnderlyingProvider({
        provider: voiceProvider,
    });
    const catalog = getRealtimeVoiceCatalog(underlyingProvider);
    const fallback = getDefaultRealtimeVoice(underlyingProvider);
    const activeVoiceId = selectedVoices?.[underlyingProvider]?.trim() || fallback;
    const activeReadAloud = resolveReadAloudProvider({ readAloudProvider });
    const showReadAloud = typeof onSelectReadAloudProvider === "function";
    const handleVoicePick = useCallback((voiceId) => {
        onSelectVoice(underlyingProvider, voiceId);
    }, [onSelectVoice, underlyingProvider]);
    const handleReadAloudVoicePick = useCallback((voiceId) => {
        onSelectReadAloudVoice?.(voiceId);
    }, [onSelectReadAloudVoice]);
    const activeReadAloudVoiceId = selectedVoices?.stella?.trim() || DEFAULT_STELLA_TTS_VOICE;
    const handleReadAloudPick = useCallback((provider) => {
        if (disabled || !onSelectReadAloudProvider)
            return;
        if (provider === activeReadAloud)
            return;
        onSelectReadAloudProvider(provider);
    }, [activeReadAloud, disabled, onSelectReadAloudProvider]);
    const labelSourceText = underlyingProvider === "xai"
        ? t("settings.voiceCatalog.source.xai")
        : underlyingProvider === "openai"
            ? t("settings.voiceCatalog.source.openai")
            : t("settings.voiceCatalog.source.gptlive");
    return (<col {...s.voiceCatalogPicker} {...((disabled || undefined) ? s.voiceCatalogPickerDisabled : null)}>
      <row {...s.voiceCatalogPickerLabel}>
        <text {...s.voiceCatalogPickerLabel}>{t("settings.voiceCatalog.label")}</text>
        <text {...s.voiceCatalogPickerLabel} {...s.voiceCatalogPickerLabelSource}>
          {labelSourceText}
        </text>
      </row>

      <VoiceStepper catalog={catalog} activeVoiceId={activeVoiceId} sourceLabel={labelSourceText} onPick={handleVoicePick} disabled={disabled} />
      {showReadAloud ? (<col {...s.voiceCatalogReadaloud}>
          <row {...s.voiceCatalogPickerLabel}>
            <text {...s.voiceCatalogPickerLabel}>{t("settings.voiceCatalog.readAloud.label")}</text>
            <Segmented id="voice-read-aloud-provider" size="sm" label={t("settings.voiceCatalog.readAloud.ariaLabel")} value={activeReadAloud} disabled={disabled} onValueChange={(next) => handleReadAloudPick(next)} items={[{ value: "stella", label: "Speechify", title: t("settings.voiceCatalog.readAloud.stellaTitle") }, { value: "openai", label: "OpenAI", title: t("settings.voiceCatalog.readAloud.openaiTitle") }]} />
          </row>
          {activeReadAloud === "stella" ? (<VoiceStepper catalog={STELLA_TTS_VOICES} activeVoiceId={activeReadAloudVoiceId} sourceLabel={t("settings.voiceCatalog.source.stella")} onPick={handleReadAloudVoicePick} disabled={disabled || !onSelectReadAloudVoice} />) : null}
          <text w="full" {...s.voiceCatalogReadaloudDesc}>
            {t("settings.voiceCatalog.readAloud.description")}
          </text>
        </col>) : null}
    </col>);
}
