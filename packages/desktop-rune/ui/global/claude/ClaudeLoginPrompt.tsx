import { Button, TextField } from "../../kit";
import { useEngineConnectPrompt } from "../cloud/EngineConnectPrompt.styles";
import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import type { ClaudeLogin } from "@/features/claude/use-claude-login";

const K = "settings.engineAccounts.claudeLogin";

export function ClaudeLoginPrompt({ login }: { login: ClaudeLogin }) {
  const s = useEngineConnectPrompt();
  const t = useT();
  const [code, setCode] = useState("");
  const { flow, starting, submitting, error, failed } = login;
  const loginId = flow?.loginId ?? null;
  const approving = flow !== null && !flow.pasting;

  useEffect(() => {
    if (loginId) setCode("");
  }, [loginId]);

  if (!login.open) return null;
  const target = flow?.target ?? starting ?? failed;
  const where =
    target?.place === "cloud"
      ? t(`${K}.whereCloud`)
      : target?.place === "device"
        ? t(`${K}.whereDevice`, {
            place: target.deviceName ?? t("settings.engineAccounts.claude.otherComputer"),
          })
        : t(`${K}.whereComputer`);

  const inlineCancel = (starting || approving) && !failed;

  return (
    <col {...s.engineConnectPrompt} role="group" label={where}>
      <row w="full" align="center" justify="between" gap={12}>
        <text grow={1} minW={0} {...s.engineConnectPromptHint} spans={starting
            ? [{ t: t(`${K}.starting`) }]
            : failed && !flow
              ? [{ t: where }]
              : approving
                ? [{ t: `${where} ${t(`${K}.approve`)} ` }, { t: t(`${K}.useCode`), href: "l0", u: s.engineConnectPromptLink.color, c: s.engineConnectPromptLink.color }]
                : [{ t: `${where} ${t(`${K}.opened`)}${flow ? " " : ""}` }, ...(flow ? [{ t: t(`${K}.reopen`), href: "l0", u: s.engineConnectPromptLink.color, c: s.engineConnectPromptLink.color }] : [])]} onLink={login.reopen} />
        {inlineCancel ? (
          <Button variant="ghost" size="sm" onPress={login.cancel}>{t("common.cancel")}</Button>
        ) : null}
      </row>
      {approving || starting ? null : (
        <TextField id="claude-login-code" code value={code} onValueChange={setCode} onSubmit={() => { if (flow) void login.submit(code); }} placeholder={t(`${K}.codeLabel`)} label={t(`${K}.codeLabel`)} hideLabel spellcheck={false} disabled={!flow || submitting} />
      )}
      {failed ? (
        <text w="full" {...s.engineConnectPromptError} role="alert">
          {error ?? t(`${K}.failed`)}
        </text>
      ) : null}
      {inlineCancel ? null : (
        <row {...s.engineConnectPromptActions}>
          <Button variant="ghost" onPress={login.cancel}>{t("common.cancel")}</Button>
          {failed ? (
            <Button variant="primary" onPress={login.restart}>{t(`${K}.startAgain`)}</Button>
          ) : (
            <Button variant="primary" onPress={() => void login.submit(code)} disabled={!flow || submitting || !code.trim()}>{submitting ? t(`${K}.submitting`) : t(`${K}.submit`)}</Button>
          )}
        </row>
      )}
    </col>
  );
}
