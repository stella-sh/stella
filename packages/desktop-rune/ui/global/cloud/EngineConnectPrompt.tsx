import { Button, TextField } from "../../kit";
import { useEngineConnectPrompt } from "./EngineConnectPrompt.styles";
import { useState } from "react";
import { useT } from "@/shared/i18n";
import type { EngineConnect } from "@/features/cloud/use-engine-connect";

export function EngineConnectPrompt({ connect }: { connect: EngineConnect }) {
  const s = useEngineConnectPrompt();
  const t = useT();
  const { flow, error, busy } = connect;
  const [pasted, setPasted] = useState("");
  if (!flow) return null;

  if (flow.kind === "paste") {
    return (
      <col {...s.engineConnectPrompt} role="group">
        <text w="full" {...s.engineConnectPromptHint}>
          {t("settings.engineAccounts.pasteHintChatgpt")}
        </text>
        <TextField id="engine-connect-paste" value={pasted} onValueChange={setPasted} onSubmit={() => void connect.finish(pasted)} placeholder={t("settings.engineAccounts.pastePlaceholderUrl")} label={t("settings.engineAccounts.pastePlaceholderUrl")} hideLabel inputMode="url" spellcheck={false} disabled={busy} />
        {error ? (
          <text w="full" {...s.engineConnectPromptError} role="alert">
            {error}
          </text>
        ) : null}
        <row {...s.engineConnectPromptActions}>
          <Button variant="ghost" onPress={connect.cancel}>{t("common.cancel")}</Button>
          <Button variant="ghost" onPress={connect.openAuthorizePage}>{t("settings.engineAccounts.openChatgptAgain")}</Button>
          <Button variant="primary" onPress={() => void connect.finish(pasted)} disabled={busy || !pasted.trim()}>{busy ? t("settings.engineAccounts.connecting") : t("settings.engineAccounts.finish")}</Button>
        </row>
      </col>
    );
  }

  return (
    <row w="full" py={4} align="center" justify="between" gap={12} role="group">
      <text grow={1} minW={0} {...s.engineConnectPromptHint}>
        {t("settings.engineAccounts.chatgptBrowserWaiting")}
      </text>
      <Button variant="ghost" size="sm" onPress={connect.cancel}>{t("common.cancel")}</Button>
    </row>
  );
}
