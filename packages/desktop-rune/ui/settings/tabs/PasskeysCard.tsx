import { SettingsCard, SettingsCardDesc, SettingsRow } from "../parts";
import { Button, ConfirmDialog } from "../../kit";
import { useSettings } from "../settings.styles";
import { SettingsCardTitle } from "../settings-card-targets";
import { useCallback, useEffect, useState } from "react";
import { authClient } from "@/global/auth/lib/auth-client";
import { getCachedDateTimeFormat } from "@/app/usage/format";
import { useT } from "@/shared/i18n";

type PasskeyRow = {
  id: string;
  name?: string | null;
  createdAt?: string | Date | null;
  deviceType?: string | null;
};

type PasskeyFetch = (
  path: string,
  options?: { method?: string; body?: Record<string, unknown> },
) => Promise<{
  data: PasskeyRow[] | { status?: boolean } | null;
  error: { message?: string } | null;
}>;

const passkeyFetch = (): PasskeyFetch =>
  (authClient as unknown as { $fetch: PasskeyFetch }).$fetch;

export function PasskeysCard() {
  const s = useSettings();
  const t = useT();
  const [passkeys, setPasskeys] = useState<PasskeyRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await passkeyFetch()("/passkey/list-user-passkeys", {
        method: "GET",
      });
      if (result.error || !Array.isArray(result.data)) {
        throw new Error(result.error?.message ?? "list failed");
      }
      setPasskeys(result.data);
      setError(null);
    } catch {
      setError(t("settings.passkeys.loadError"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const add = useCallback(() => {
    setBusy(true);
    void authClient.passkey
      .addPasskey()
      .then((result) => {
        if (result.error) throw new Error(result.error.message ?? "add failed");
        return load();
      })
      .catch(() => setError(t("settings.passkeys.loadError")))
      .finally(() => setBusy(false));
  }, [load, t]);

  const [confirming, setConfirming] = useState<string | null>(null);
  const remove = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        await passkeyFetch()("/passkey/delete-passkey", {
          method: "POST",
          body: { id },
        });
        await load();
      } catch {
        throw new Error(t("settings.passkeys.loadError"));
      } finally {
        setBusy(false);
      }
    },
    [load, t],
  );

  if (window.desktop) return null;

  return (
    <SettingsCard>
      <SettingsCardTitle titleKey="settings.passkeys.title" />
      <SettingsCardDesc>
        {t("settings.passkeys.description")}
      </SettingsCardDesc>
      {error ? (
        <SettingsCardDesc error role="alert">
          {error}
        </SettingsCardDesc>
      ) : null}
      {passkeys?.map((passkey) => (
        <SettingsRow key={passkey.id}>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              {passkey.name || t("settings.passkeys.unnamed")}
            </text>
            <text w="full" {...s.settingsRowSublabel}>
              {passkey.createdAt
                ? getCachedDateTimeFormat(undefined, "passkeys:date", {
                    dateStyle: "short",
                  }).format(new Date(passkey.createdAt))
                : ""}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            <Button variant="danger" size="sm" disabled={busy} onPress={() => setConfirming(passkey.id)}>{t("settings.passkeys.remove")}</Button>
          </row>
        </SettingsRow>
      ))}
      <row {...s.settingsRowControl}>
        <Button size="sm" disabled={busy} onPress={add}>{t("settings.passkeys.add")}</Button>
      </row>
      <ConfirmDialog
        id="settings-passkey-remove"
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={t("settings.passkeys.confirmTitle")}
        body={t("settings.passkeys.confirmBody")}
        confirmLabel={t("settings.passkeys.remove")}
        onConfirm={() => (confirming ? remove(confirming) : undefined)}
      />
    </SettingsCard>
  );
}
