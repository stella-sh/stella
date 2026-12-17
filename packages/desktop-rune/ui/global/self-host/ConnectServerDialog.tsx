import { Button, Dialog, DialogHeader, DialogTitle, TextField } from "../../kit";
import { useSelfHost } from "./self-host.styles";
import { useCallback, useEffect, useState } from "react";
import type { ServerDiscovery } from "@stella/contracts/self-host";
import { useT } from "@/shared/i18n";

type Step =
  | { kind: "enter" }
  | { kind: "checking" }
  | { kind: "confirm"; server: string; discovery: ServerDiscovery }
  | { kind: "connecting"; server: string; discovery: ServerDiscovery }
  | { kind: "restarting"; discovery: ServerDiscovery };

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

const releasedOn = (value: string | null) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};

export function ConnectServerDialog({
  initialLink,
  notice,
  onClose,
}: {
  initialLink: string | null;
  notice?: string;
  onClose: () => void;
}) {
  const s = useSelfHost();
  const t = useT();
  const [text, setText] = useState(initialLink ?? "");
  const [step, setStep] = useState<Step>({ kind: "enter" });
  const [error, setError] = useState<string | null>(null);

  const inspect = useCallback(
    async (value: string) => {
      const api = window.desktop?.selfHost;
      if (!api) {
        setError(t("selfHost.connect.unavailable"));
        return;
      }
      setError(null);
      setStep({ kind: "checking" });
      const result = await api.inspectLink(value);
      if (!result.ok) {
        setError(result.error);
        setStep({ kind: "enter" });
        return;
      }
      setStep({ kind: "confirm", server: result.server, discovery: result.discovery });
    },
    [t],
  );

  useEffect(() => {
    if (initialLink) void inspect(initialLink);
  }, [initialLink, inspect]);

  const connect = useCallback(async () => {
    if (step.kind !== "confirm") return;
    const api = window.desktop?.selfHost;
    if (!api) return;
    setError(null);
    setStep({ kind: "connecting", server: step.server, discovery: step.discovery });
    const result = await api.connect(text.trim() || initialLink || "");
    if (!result.ok) {
      setError(result.error);
      setStep({ kind: "confirm", server: step.server, discovery: step.discovery });
      return;
    }
    if (result.relaunching) {
      setStep({ kind: "restarting", discovery: step.discovery });
      return;
    }
    onClose();
  }, [initialLink, onClose, step, text]);

  const busy = step.kind === "checking" || step.kind === "connecting" || step.kind === "restarting";

  return (
    <Dialog id="connect-server-dialog" open onOpenChange={(open) => {
        if (!open && step.kind !== "restarting" && step.kind !== "connecting") onClose();
      }} fit>
        <DialogHeader>
          <DialogTitle>
            {step.kind === "restarting"
              ? t("selfHost.connect.restartingTitle", { name: step.discovery.name })
              : t("selfHost.connect.title")}
          </DialogTitle>
        </DialogHeader>

        {step.kind === "enter" || step.kind === "checking" ? (
          <col {...s.selfHostDialogBody}>
            <text w="full" {...s.selfHostDialogDescription}>
              {t("selfHost.connect.intro")}
            </text>
            {notice ? <text w="full" {...s.selfHostDialogNotice}>{notice}</text> : null}
            <TextField id="connect-server-link" code inputMode="url" multiline rows={3} value={text} spellcheck={false} autoFocus placeholder="stella://pair?server=…&code=…" label={t("selfHost.connect.linkLabel")} hideLabel onValueChange={setText} disabled={busy} />
            {error ? (
              <text w="full" {...s.selfHostDialogError} role="alert">
                {error}
              </text>
            ) : null}
            <row {...s.selfHostDialogActions}>
              <Button size="lg" onPress={onClose}>{t("common.cancel")}</Button>
              <Button variant="primary" size="lg" onPress={() => void inspect(text)} disabled={busy || !text.trim()}>
                {step.kind === "checking" ? t("selfHost.connect.checking") : t("common.continue")}
              </Button>
            </row>
          </col>
        ) : step.kind === "confirm" || step.kind === "connecting" ? (
          <col {...s.selfHostDialogBody}>
            <col {...s.selfHostServer}>
              <text w="full" {...s.selfHostServerName}>{step.discovery.name}</text>
              <text w="full" {...s.selfHostServerHost}>{hostOf(step.server)}</text>
              {releasedOn(step.discovery.releasedAt) ? (
                <text w="full" {...s.selfHostServerMeta}>
                  {t("selfHost.connect.version", { date: releasedOn(step.discovery.releasedAt)! })}
                </text>
              ) : null}
            </col>
            <text w="full" {...s.selfHostDialogNotice}>
              {step.discovery.ownerMode
                ? t("selfHost.connect.ownerNotice")
                : t("selfHost.connect.hostedNotice")}
            </text>
            <text w="full" {...s.selfHostDialogText} {...s.selfHostDialog_selfHostDialogText}>{t("selfHost.connect.restartNotice")}</text>
            {error ? (
              <text w="full" {...s.selfHostDialogError} role="alert">
                {error}
              </text>
            ) : null}
            <row {...s.selfHostDialogActions}>
              <Button size="lg" onPress={onClose} disabled={step.kind === "connecting"}>{t("common.cancel")}</Button>
              <Button variant="primary" size="lg" onPress={() => void connect()} disabled={step.kind === "connecting"}>{step.kind === "connecting" ? t("selfHost.connect.connecting") : t("selfHost.connect.connect")}</Button>
            </row>
          </col>
        ) : (
          <col {...s.selfHostDialogBody}>
            <text w="full" {...s.selfHostDialogText} {...s.selfHostDialog_selfHostDialogText}>{t("selfHost.connect.restarting")}</text>
            <col w="full" {...s.selfHostDialogProgress} />
          </col>
        )}
    </Dialog>
  );
}
