import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { lighterModelLine } from "@stella/contracts/billing-usage-copy";
import { Text } from "./Text";
import { useRouter } from "expo-router";
import {
  dismissComposerNotice,
  useComposerNotice,
  type ComposerNoticeKind,
} from "../lib/composer-notice";
import { useLocale, useT } from "../i18n";
import { CONNECT_PLAN_COPY } from "@stella/contracts/connect-plan-offer";
import { startConnectPlan } from "../lib/connect-plan";
import { useOpenAccount } from "../lib/use-open-account";
import { useServerFeatures } from "../lib/server-features";
import { isSelfHostedLaunch } from "../lib/server-registry";
import { useBackendView } from "../lib/backend";
import { authClient } from "../lib/auth-client";
import { useColors } from "../theme/theme-context";
import type { Colors } from "../theme/colors";
import { fonts } from "../theme/fonts";
import { Icon, type IconName } from "./Icon";
import { ProviderMark } from "./chat-settings/ProviderMark";

const KIND_ICON: Record<ComposerNoticeKind, IconName> = {
  "sign-in": "user",
  upgrade: "arrow-up-circle",
  limit: "clock",
  provider: "alert-circle",
  server: "refresh-cw",
  "send-failed": "alert-circle",
};

export function ComposerNotice({
  conversationId,
}: {
  conversationId: string | null | undefined;
}) {
  const colors = useColors();
  const t = useT();
  const locale = useLocale();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const openAccount = useOpenAccount();
  const notice = useComposerNotice(conversationId);
  const features = useServerFeatures();
  const session = authClient.useSession();
  const signedIn = Boolean(session.data?.user);
  const billingStatus = useBackendView("billing.status", signedIn && !isSelfHostedLaunch ? {} : "skip").value;
  const lighterUntil = billingStatus?.usage?.lighterModelUntil ?? null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (typeof lighterUntil !== "number" || lighterUntil <= Date.now()) return;
    setNow(Date.now());
    const delay = Math.min(60 * 60 * 1000, Math.max(1000, lighterUntil - Date.now() + 500));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [lighterUntil]);

  const lighterText = useMemo(
    () => lighterModelLine(billingStatus, now, locale, t),
    [billingStatus, locale, now, t],
  );

  if (!notice) {
    if (!lighterText) return null;
    return (
      <View style={styles.lighterLine} accessibilityRole="summary" testID="lighter-model-notice">
        <Text style={styles.lighterText}>{lighterText}</Text>
      </View>
    );
  }

  const dismiss = () => dismissComposerNotice(notice.id);
  const title =
    notice.kind === "server" ? t("mobile.selfHost.behindTitle") : notice.title;
  const description =
    notice.kind === "server" ? t("mobile.selfHost.behindBody") : notice.description;
  const primary =
    notice.connectPlan && features.billing
      ? {
          label: CONNECT_PLAN_COPY.plans,
          onPress: () => {
            dismiss();
            openAccount();
          },
        }
      : notice.connectPlan
        ? {
            label: CONNECT_PLAN_COPY.connectChatGpt,
            onPress: () => {
              dismiss();
              startConnectPlan(notice.conversationId);
            },
          }
      : notice.kind === "sign-in"
      ? {
          label: "Sign in",
          onPress: () => {
            dismiss();
            router.replace(
              isSelfHostedLaunch
                ? { pathname: "/connect-server", params: { reason: "signed-out" } }
                : "/login",
            );
          },
        }
      : notice.kind === "upgrade" && features.billing
        ? {
            label: CONNECT_PLAN_COPY.plans,
            onPress: () => {
              dismiss();
              openAccount();
            },
          }
        : notice.action
          ? {
              label: notice.action.label,
              onPress: () => {
                dismiss();
                notice.action!.onPress();
              },
            }
          : null;

  const secondary =
    notice.connectPlan && features.billing
      ? {
          label: CONNECT_PLAN_COPY.connectChatGpt,
          brand: "chatgpt",
          onPress: () => {
            dismiss();
            startConnectPlan(notice.conversationId);
          },
        }
      : null;

  const inline = notice.kind === "limit";
  const button = (action: { label: string; onPress: () => void }, compact: boolean) => (
    <Pressable
      accessibilityRole="button"
      onPress={action.onPress}
      style={({ pressed }) => [
        styles.primaryButton,
        compact && styles.primaryButtonCompact,
        pressed && styles.primaryButtonPressed,
      ]}
    >
      <Text style={styles.primaryText}>{action.label}</Text>
    </Pressable>
  );
  const secondaryButton = (action: { label: string; onPress: () => void; brand?: string }) => (
    <Pressable
      accessibilityRole="button"
      onPress={action.onPress}
      style={({ pressed }) => [styles.secondaryButton, pressed && styles.secondaryButtonPressed]}
    >
      {action.brand ? <ProviderMark provider={action.brand} size={15} /> : null}
      <Text style={styles.secondaryText}>{action.label}</Text>
    </Pressable>
  );

  return (
    <View
      style={[styles.card, inline && styles.cardInline]}
      accessibilityRole="summary"
      testID="composer-notice"
    >
      <View style={styles.icon}>
        <Icon name={KIND_ICON[notice.kind]} size={17} color={colors.text} />
      </View>
      <View style={styles.body}>
        <Text style={styles.title}>{title}</Text>
        {inline ? (
          <View style={styles.inlineRow}>
            <Text style={[styles.description, styles.inlineDescription]}>{description ?? ""}</Text>
            {primary ? button(primary, true) : null}
          </View>
        ) : description ? (
          <Text style={styles.description}>{description}</Text>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("common.close")}
        hitSlop={8}
        onPress={dismiss}
        style={[styles.dismiss, inline && styles.dismissInline]}
      >
        <Icon name="x" size={14} color={colors.textMuted} />
      </Pressable>
      {primary && !inline ? (
        <View style={styles.actions}>
          {secondary ? secondaryButton(secondary) : null}
          {button(primary, false)}
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    card: {
      alignSelf: "stretch",
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: 15,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 10,
      padding: 11,
      paddingRight: 36,
    },
    cardInline: { paddingVertical: 8 },
    inlineRow: {
      alignItems: "center",
      flexDirection: "row",
      gap: 10,
      marginTop: 8,
      marginRight: -23,
    },
    inlineDescription: { flex: 1, marginTop: 0 },
    icon: {
      alignItems: "center",
      backgroundColor: colors.muted,
      borderRadius: 10,
      height: 32,
      justifyContent: "center",
      width: 32,
    },
    body: { flex: 1, minWidth: 180 },
    title: {
      color: colors.text,
      fontFamily: fonts.sans.semiBold,
      fontSize: 14,
      lineHeight: 19,
    },
    description: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 12,
      lineHeight: 17,
      marginTop: 2,
    },
    dismissInline: { top: 5.5 },
    dismiss: {
      alignItems: "center",
      height: 24,
      justifyContent: "center",
      position: "absolute",
      right: 8,
      top: 8,
      width: 24,
    },
    actions: {
      flexDirection: "row",
      gap: 8,
      justifyContent: "flex-end",
      width: "100%",
    },
    secondaryButton: {
      alignItems: "center",
      backgroundColor: colors.muted,
      borderColor: colors.border,
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      gap: 6,
      paddingHorizontal: 14,
      paddingVertical: 8,
    },
    secondaryButtonPressed: { opacity: 0.75 },
    secondaryText: {
      color: colors.text,
      fontFamily: fonts.sans.semiBold,
      fontSize: 13,
    },
    primaryButton: {
      alignItems: "center",
      backgroundColor: colors.accent,
      borderRadius: 999,
      paddingHorizontal: 16,
      paddingVertical: 8,
    },
    primaryButtonCompact: { paddingHorizontal: 14, paddingVertical: 5 },
    primaryButtonPressed: {
      backgroundColor: colors.accentHover,
    },
    primaryText: {
      color: colors.accentForeground,
      fontFamily: fonts.sans.semiBold,
      fontSize: 13,
    },
    lighterLine: {
      alignSelf: "stretch",
      paddingHorizontal: 8,
      paddingVertical: 2,
    },
    lighterText: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 12,
      lineHeight: 16,
      textAlign: "center",
    },
  });
