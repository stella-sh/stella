import { SettingsCard, SettingsCardDesc, SettingsRow } from "../parts";
import { Button, ConfirmDialog } from "../../kit";
import { useSettings } from "../settings.styles";
import { SettingsCardTitle } from "../settings-card-targets";
import { useCallback, useEffect, useState } from "react";
import type { AccountSessionSummary } from "@stella/contracts/auth-session";
import {
  listAccountSessions,
  revokeAccountSession,
} from "@/global/auth/services/auth";
import { getCachedDateTimeFormat } from "@/app/usage/format";
import { useT } from "@/shared/i18n";

const deviceLabel = (session: AccountSessionSummary, unknown: string): string => {
  const ua = session.userAgent ?? "";
  if (/iphone/i.test(ua)) return "iPhone";
  if (/ipad/i.test(ua)) return "iPad";
  if (/android/i.test(ua)) return "Android";
  if (/windows/i.test(ua)) return "Windows";
  if (/macintosh|mac os/i.test(ua)) return "Mac";
  if (/linux/i.test(ua)) return "Linux";
  return ua ? ua.slice(0, 48) : unknown;
};

const LOAD_TIMEOUT_MS = 15_000;

export function SessionsCard() {
  const s = useSettings();
  const t = useT();
  const [sessions, setSessions] = useState<AccountSessionSummary[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<AccountSessionSummary | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const timeout = new Promise<never>((_, reject) =>
        window.setTimeout(() => reject(new Error("timeout")), LOAD_TIMEOUT_MS),
      );
      const next = await Promise.race([listAccountSessions(), timeout]);
      if (next.length === 0) throw new Error("empty");
      setSessions(next);
    } catch {
      setSessions((current) => current ?? []);
      setError(t("settings.sessions.loadError"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = useCallback(
    async (sessionId: string) => {
      setRevoking(sessionId);
      try {
        await revokeAccountSession(sessionId);
        await load();
      } catch {
        throw new Error(t("settings.sessions.loadError"));
      } finally {
        setRevoking(null);
      }
    },
    [load, t],
  );

  return (
    <SettingsCard>
      <SettingsCardTitle titleKey="settings.sessions.title" />
      <SettingsCardDesc>
        {t("settings.sessions.description")}
      </SettingsCardDesc>
      {error ? (
        <SettingsRow>
          <SettingsCardDesc error role="alert">
            {error}
          </SettingsCardDesc>
          <row {...s.settingsRowControl}>
            <Button size="sm" onPress={() => void load()}>{t("common.tryAgain")}</Button>
          </row>
        </SettingsRow>
      ) : sessions === null ? (
        <SettingsCardDesc>{t("common.loading")}</SettingsCardDesc>
      ) : null}
      {sessions?.map((session) => (
        <SettingsRow key={session.id}>
          <col {...s.settingsRowInfo}>
            <text w="full" {...s.settingsRowLabel}>
              {session.current && !session.userAgent
                ? t("settings.sessions.current")
                : session.current
                  ? `${deviceLabel(session, t("settings.sessions.unknownDevice"))} · ${t("settings.sessions.current")}`
                  : deviceLabel(session, t("settings.sessions.unknownDevice"))}
            </text>
            <text w="full" {...s.settingsRowSublabel}>
              {[
                session.ipAddress,
                session.updatedAt
                  ? getCachedDateTimeFormat(undefined, "sessions:dateTime", {
                      dateStyle: "short",
                      timeStyle: "medium",
                    }).format(new Date(session.updatedAt))
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </text>
          </col>
          <row {...s.settingsRowControl}>
            {!session.current ? (
              <Button variant="danger" size="sm" disabled={revoking === session.id} onPress={() => setConfirming(session)}>{revoking === session.id
                  ? t("settings.sessions.revoking")
                  : t("settings.sessions.revoke")}</Button>
            ) : null}
          </row>
        </SettingsRow>
      ))}
      <ConfirmDialog
        id="settings-session-revoke"
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={t("settings.sessions.confirmTitle", { device: confirming ? deviceLabel(confirming, t("settings.sessions.unknownDevice")) : "" })}
        body={t("settings.sessions.confirmBody")}
        confirmLabel={t("settings.sessions.revoke")}
        onConfirm={() => (confirming ? revoke(confirming.id) : undefined)}
      />
    </SettingsCard>
  );
}
