import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { invalidateDictationRoute } from "@/features/dictation/services/dictation-transcriber";
import { invalidateOnDeviceDictation, onDeviceDictationStatus, openSystemDictationSettings } from "@/features/dictation/services/on-device-dictation";
import { Button, Dialog, DialogBody, DialogTitle, Icons, TextField } from "../kit";
import { font, fontSize, look as textLook, useTokens } from "../theme";

export const DICTATION_KEY_NEEDED_EVENT = "stella:dictation-key-needed";
export const DICTATION_KEY_SAVED_EVENT = "stella:dictation-key-saved";

const OPENROUTER_KEYS_URL = "https://openrouter.ai/keys";
const PAD_X = 24;
const DESCRIPTION_TEXT = textLook(fontSize.base, font.sansWeight, { lh: 1.55 });

let mountedHosts = 0;

export const requestDictationKey = (): boolean => {
  if (mountedHosts === 0) return false;
  window.dispatchEvent(new CustomEvent(DICTATION_KEY_NEEDED_EVENT));
  return true;
};

/** desktop-ui's `DictationKeyDialog`: asks for an OpenRouter key when dictation has no route, or points at the system's dictation setting. */
export function DictationKeyDialog() {
  const t = useT();
  const tokens = useTokens();
  const c = tokens.c;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [systemDictationOff, setSystemDictationOff] = useState(false);

  useEffect(() => {
    const show = () => {
      setDraft("");
      setError(null);
      setSystemDictationOff(false);
      setOpen(true);
      void onDeviceDictationStatus().then((status) => {
        setSystemDictationOff(status?.available === false && status.reason === "dictation-off");
      });
    };
    mountedHosts += 1;
    window.addEventListener(DICTATION_KEY_NEEDED_EVENT, show);
    return () => {
      mountedHosts -= 1;
      window.removeEventListener(DICTATION_KEY_NEEDED_EVENT, show);
    };
  }, []);

  const save = async () => {
    const key = draft.trim();
    if (!key || saving) return;
    const saveCredential = window.desktop?.system?.saveLlmCredential;
    if (!saveCredential) {
      setError(t("features.dictation.keyDialog.unavailable"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await saveCredential({ provider: "openrouter", label: "OpenRouter", plaintext: key });
      invalidateDictationRoute();
      setOpen(false);
      window.dispatchEvent(new CustomEvent(DICTATION_KEY_SAVED_EVENT));
    } catch (err) {
      setError((err as Error).message || t("features.dictation.keyDialog.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!open || !systemDictationOff) return;
    const recheck = () => {
      invalidateOnDeviceDictation();
      void onDeviceDictationStatus().then((status) => {
        if (!status?.available) return;
        invalidateDictationRoute();
        setOpen(false);
      });
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [open, systemDictationOff]);

  if (!open) return null;
  return (
    <Dialog id="dictation-key-dialog" open fit label={t("features.dictation.keyDialog.title")} onOpenChange={(next) => (next ? null : setOpen(false))}>
      <col w="full" align="start" pt={20} pr={PAD_X} pb={14} pl={PAD_X} borderSides={[0, 0, 1, 0]} border={c.borderWeak} shrink={false}>
        <DialogTitle>{t("features.dictation.keyDialog.title")}</DialogTitle>
        <text {...DESCRIPTION_TEXT} color={c.textBase} w="full" mt={6}>
          {t("features.dictation.keyDialog.description")}
        </text>
      </col>
      <DialogBody>
        <col w="full" pt={14} px={PAD_X} pb={20} gap={10} align="stretch">
          {systemDictationOff ? (
            <row wrap align="end" gap={8} rowGap={4} mb={4}>
              <text size={fontSize.sm} lineHeight={fontSize.sm * 1.5} color={c.textBase}>
                {t("features.dictation.keyDialog.systemDictationOff")}
              </text>
              <box selfAlign="start">
                <Button variant="secondary" size="sm" onPress={openSystemDictationSettings}>
                  {t("features.dictation.keyDialog.openSystemSettings")}
                </Button>
              </box>
            </row>
          ) : null}
          <TextField
            id="dictation-key-field"
            icon={Icons.stella.KeyRound}
            secure
            spellcheck={false}
            autoFocus
            disabled={saving}
            value={draft}
            placeholder="sk-or-…"
            label={t("features.dictation.keyDialog.inputLabel")}
            hideLabel
            onValueChange={setDraft}
            error={error ?? undefined}
            onSubmit={() => void save()}
          />
          <box selfAlign="start">
            <Button variant="ghost" size="sm" iconRight={Icons.stella.ExternalLink} onPress={() => window.desktop?.system?.openExternal?.(OPENROUTER_KEYS_URL)}>
              {t("features.dictation.keyDialog.getKey")}
            </Button>
          </box>
          <row w="full" justify="end" gap={10} mt={6}>
            <Button onPress={() => setOpen(false)} disabled={saving}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onPress={() => void save()} busy={saving} disabled={!draft.trim()}>
              {saving ? t("features.dictation.keyDialog.saving") : t("features.dictation.keyDialog.save")}
            </Button>
          </row>
        </col>
      </DialogBody>
    </Dialog>
  );
}
