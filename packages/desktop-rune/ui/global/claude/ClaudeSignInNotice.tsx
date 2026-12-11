import { Icons, Notice, type NoticeAction, showToast } from "../../kit";
import { font, fontSize, look, useTokens } from "../../theme";
import { useT } from "@/shared/i18n";
import type { ComposerNotice } from "@/features/chat/composer-notice-store";
import { ClaudeLoginPrompt } from "./ClaudeLoginPrompt";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { rememberClaudeHeadsUpDismissed } from "@/features/claude/use-claude-login-heads-up";
import { useClaudeLogin, type ClaudeLoginTarget } from "@/features/claude/use-claude-login";
import { useClaudeInstallThenSignIn } from "@/features/claude/use-claude-cli-install";
import { ClaudeCliInstallStatus } from "./ClaudeCliInstallStatus";

const sameEmail = (a: string | undefined, b: string | undefined) =>
  Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

export function ClaudeSignInNotice({
  notice,
  compact,
  onDismiss,
}: {
  notice: ComposerNotice;
  compact: boolean;
  onDismiss: () => void;
}) {
  const tokens = useTokens();
  const t = useT();
  const local = useClaudeLocalAccounts();
  const continues = notice.claudeSignIn?.continues === true;
  const login = useClaudeLogin({
    onSignedIn: (result) => {
      onDismiss();
      showToast({
        title: continues
          ? t("claudeLogin.signedInContinuing")
          : result.email
            ? t("claudeLogin.signedInAsResend", { email: result.email })
            : t("claudeLogin.signedInResend"),
      });
      void local.reload();
    },
  });
  const email = notice.claudeSignIn?.email;
  const cloud = notice.claudeSignIn?.place === "cloud";
  const missingCli = !cloud && local.available && local.loaded && !local.cliInstalled;
  const canSignIn = cloud || (local.available && (!local.loaded || local.cliInstalled));

  const target = (): ClaudeLoginTarget => {
    if (cloud) return email ? { place: "cloud", email } : { place: "cloud" };
    if (email) {
      const config = local.configs.find((entry) => !entry.isDefault && sameEmail(entry.email, email));
      return config ? { place: "local", configId: config.configId, email } : { place: "local", email };
    }
    return local.defaultSignedOut ? { place: "local", configId: "default" } : { place: "local" };
  };

  const install = useClaudeInstallThenSignIn({
    reload: local.reload,
    signIn: () =>
      void login.start(email ? { place: "local", email } : { place: "local", configId: "default" }),
  });
  const offerInstall = missingCli && install.available;

  const actions: NoticeAction[] = [];
  if (offerInstall && !login.open && !install.installing && install.state.status !== "error") actions.push({ label: t("claudeInstall.install"), variant: "primary", onPress: () => void install.run() });
  if (!login.open && canSignIn) actions.push({ label: t("claudeLogin.signIn"), variant: "primary", onPress: () => void login.start(target()) });
  const sub = (text: string) => (
    <text {...SUB_TEXT} color={tokens.c.textWeak} w="full" maxLines={3}>
      {text}
    </text>
  );

  return (
    <Notice
      icon={Icons.stella.LogIn}
      size={compact ? "sm" : "md"}
      actions={actions}
      dismissLabel={t("common.close")}
      onDismiss={() => {
        login.cancel();
        const dismissKey = notice.claudeSignIn?.dismissKey;
        if (dismissKey) rememberClaudeHeadsUpDismissed(dismissKey);
        onDismiss();
      }}
    >
      <col w="full" gap={2}>
        <text {...(compact ? TITLE_TEXT.sm : TITLE_TEXT.md)} color={tokens.c.textStrong} w="full">
          {notice.title}
        </text>
        {notice.description ? sub(notice.description) : null}
        {missingCli && install.state.status === "idle" ? (
          <>
            {notice.title === t("claudeInstall.chatTitle") ? null : sub(t("claudeInstall.chatTitle"))}
            {sub(t("claudeInstall.ownPlan"))}
          </>
        ) : null}
        <ClaudeCliInstallStatus state={install.state} onRetry={() => void install.run()} />
        <ClaudeLoginPrompt login={login} />
      </col>
    </Notice>
  );
}

const TITLE_TEXT = { sm: look(fontSize.sm, font.emphasisWeight, { lh: 1.4 }), md: look(fontSize.base, font.emphasisWeight, { lh: 1.4 }) } as const;
const SUB_TEXT = look(fontSize.sm, font.sansWeight, { lh: 1.35 });
