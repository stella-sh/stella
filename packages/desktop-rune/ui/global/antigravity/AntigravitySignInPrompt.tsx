import { Button, TextField } from "../../kit";
import { useEngineConnectPrompt } from "../cloud/EngineConnectPrompt.styles";
import { useEffect, useState } from "react";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { useT } from "@/shared/i18n";
import type { Antigravity } from "@/features/antigravity/use-antigravity";

const K = "settings.engineAccounts";
const LOGIN = `${K}.claudeLogin`;

export function AntigravitySignInPrompt({
  antigravity,
  onStart,
}: {
  antigravity: Antigravity;
  onStart: () => void;
}) {
  const s = useEngineConnectPrompt();
  const t = useT();
  const { signIn } = antigravity;
  const [code, setCode] = useState("");
  const [rejected, setRejected] = useState<string | null>(null);
  const page = signIn.state === "running" && signIn.progress.phase === "code" ? signIn.progress : null;
  const loginId = page?.loginId ?? null;

  useEffect(() => {
    setCode("");
    setRejected(null);
  }, [loginId]);

  if (signIn.state === "idle") return null;
  const submitting = signIn.state === "running" && signIn.submitting;
  const submit = () => {
    setRejected(null);
    antigravity.submit(code).catch((error: unknown) => setRejected(error instanceof Error ? error.message : t(`${K}.errorGeneric`)));
  };

  return (
    <col {...s.engineConnectPrompt} role="group" label={t(`${K}.antigravitySignIn`)}>
      {signIn.state === "failed" ? (
        <text w="full" {...s.engineConnectPromptError} role="alert">
          {signIn.message || t(`${K}.errorGeneric`)}
        </text>
      ) : (
        <text w="full" {...s.engineConnectPromptHint} spans={page ? [{ t: `${t(`${K}.antigravityOpened`)} ` }, { t: t(`${LOGIN}.reopen`), href: "l0", u: s.engineConnectPromptLink.color, c: s.engineConnectPromptLink.color }] : [{ t: t(`${K}.antigravityPreparing`) }]} onLink={() => { if (page) openExternalUrl(page.url); }} />
      )}
      {page ? (
        <TextField id="antigravity-sign-in-code" code value={code} onValueChange={setCode} onSubmit={submit} placeholder={t(`${K}.antigravityCode`)} label={t(`${K}.antigravityCode`)} hideLabel spellcheck={false} disabled={submitting} />
      ) : null}
      {rejected ? (
        <text w="full" {...s.engineConnectPromptError} role="alert">
          {rejected}
        </text>
      ) : null}
      <row {...s.engineConnectPromptActions}>
        <Button variant="ghost" onPress={antigravity.cancel}>{t("common.cancel")}</Button>
        {signIn.state === "failed" ? (
          <Button variant="primary" onPress={onStart}>{t(`${LOGIN}.startAgain`)}</Button>
        ) : page ? (
          <Button variant="primary" onPress={submit} disabled={submitting || !code.trim()}>{submitting ? t(`${LOGIN}.submitting`) : t(`${LOGIN}.submit`)}</Button>
        ) : null}
      </row>
    </col>
  );
}
